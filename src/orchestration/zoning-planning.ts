/**
 * PB-028: Zoning and planning lookup.
 *
 * Reads a PB-024 subject-location artifact, queries a zoning/planning resolver,
 * and proposes land-use designation, general plan, specific plan, overlay, and
 * housing-element facts into the PB-021 evidence store.
 *
 * Key design decisions vs PB-025 parcel assessor:
 *
 *   - Authority is per-source (no stage constant).  Each ZoningSourceSpec carries
 *     its own AuthorityClassification validated by Zod.
 *   - Jurisdiction is per-source.  Planning sources must match the
 *     permittingJurisdiction aspect from PB-024; assessor_zoning may come from a
 *     source matching the county aspect.  Candidates from sources with a
 *     non-matching jurisdiction are rejected and recorded in the artifact.
 *   - Echo check.  The resolver must echo back the APN (or normalized address when
 *     there is no APN).  A null or mismatching echo → wrong-jurisdiction artifact.
 *   - split-zoned outcome.  A parcel that straddles two zones is an ambiguous human
 *     decision.  The resolver signals this with kind: 'split-zoned'; the stage
 *     publishes a split-zoned artifact and returns empty proposals.
 *   - Dates are per-candidate (date + dateKind).  They are preserved in the
 *     artifact but are NOT automatically mapped to SourceRecord.asOf/publishedOn;
 *     those come from ZoningSourceSpec.asOf / publishedOn only.
 *   - requestedFieldIds is read from task context, not from options.  Any field
 *     the resolver returns that is not in requestedFieldIds is outOfScope
 *     ("not requested").
 *   - overlay_zones values are sorted and deduped before being stored or hashed.
 *     Conflict comparison for overlay_zones uses set equality.
 *   - Conflicts preserve each side's authority class in the description.  Agreeing
 *     values from sources with different authority classes are NOT a conflict.
 */

import { z } from 'zod';
import { IsoDate } from '../schemas/project-input.js';
import {
  AuthorityClassification,
  ConflictRecord,
  EvidenceItem,
  ProposedFact,
  SourceRecord,
} from '../schemas/evidence.js';
import { RequestId } from '../schemas/research-request.js';
import { parseNumberText } from '../calculations/units.js';
import { getField } from '../schemas/field-catalog.js';
import {
  artifactHash,
  canonicalJson,
  publishArtifactOnce,
  readHashBoundArtifact,
  readTaskContext,
} from './task-artifacts.js';
import { evidenceRecordId, SourceExportMetadata } from '../evidence/store.js';
import type { AuthorityLevel } from '../schemas/field-catalog.js';
import {
  normalizeAddressLine,
  readSubjectLocation,
  stripPlacePrefix,
  type AspectResolution,
} from './subject-location.js';

// ─── Stage constants ──────────────────────────────────────────────────────────

/** Fields this stage proposes. */
export const PROPOSED_FIELDS = new Set([
  'land_use.assessor_zoning',
  'land_use.base_zoning_code',
  'land_use.base_zoning_name',
  'land_use.general_plan_designation',
  'land_use.gp_density_min',
  'land_use.gp_density_max',
  'land_use.specific_plan',
  'land_use.planning_area',
  'land_use.overlay_zones',
  'land_use.housing_element_site',
  'land_use.housing_element_capacity',
]);

/** Housing-element fields gated behind requestedFieldIds. */
export const HOUSING_ELEMENT_FIELDS = new Set([
  'land_use.housing_element_site',
  'land_use.housing_element_capacity',
]);

/** Field that may come from a county-level source (assessor_zoning). */
export const ASSESSOR_ZONING_FIELD = 'land_use.assessor_zoning';

/**
 * Fields outside the PB-028 checklist.  Reason: "not in the PB-028 checklist;
 * owner unconfirmed".  27 total: 7 land_use.* + 20 standards.*.
 */
export const OUT_OF_SCOPE_FIELDS = new Set([
  // land_use fields not in checklist
  'land_use.growth_management_rule',
  'land_use.development_agreement',
  'land_use.existing_entitlements',
  'land_use.pending_applications',
  'land_use.coastal_status',
  'land_use.airport_influence',
  'land_use.tribal_jurisdiction',
  // standards domain
  'standards.allowed_uses',
  'standards.max_density',
  'standards.max_units',
  'standards.max_far',
  'standards.max_height',
  'standards.max_stories',
  'standards.max_lot_coverage',
  'standards.min_lot_area',
  'standards.front_setback',
  'standards.side_setback',
  'standards.rear_setback',
  'standards.open_space',
  'standards.landscaping',
  'standards.parking',
  'standards.loading',
  'standards.design_review',
  'standards.inclusionary',
  'standards.affordability',
  'standards.unit_mix',
  'standards.impact_fees',
]);

// ─── Adapter types ────────────────────────────────────────────────────────────

/**
 * One candidate value for a field, from one specific source.
 * date and dateKind are preserved in the artifact; they are NOT automatically
 * mapped to SourceRecord.asOf/publishedOn (see docs/zoning-planning.md).
 */
export const ZoningFieldCandidate = z.strictObject({
  /** Serialized per valueKind convention: number as decimal string, boolean as
   *  "true"/"false", list as JSON-array string, text as plain string.
   *  overlay_zones: stored in sorted, deduped JSON-array form. */
  value: z.string().trim().min(1).max(4096),
  /** Zero-based index into sources[] returned by the resolver. */
  sourceIndex: z.number().int().min(0),
  /** The exact passage the value comes from; a candidate without one is refused. */
  supportingPassage: z.string().trim().min(1).max(8192),
  supportingLocator: z.string().trim().max(512).optional(),
  /** The effective or data-as-of date this specific value is valid for, when
   *  the source explicitly states one.  Never invented. */
  date: IsoDate.optional(),
  /** What the date represents. */
  dateKind: z.enum(['effective', 'data-as-of', 'published']).optional(),
});
export type ZoningFieldCandidate = z.infer<typeof ZoningFieldCandidate>;

/**
 * Source metadata the resolver supplies.
 * authority is per-source and Zod-validated (no stage constant).
 * jurisdiction declares which jurisdiction this source governs.
 * asOf and publishedOn come from the source itself; never invent them.
 */
export const ZoningSourceSpec = z.strictObject({
  citation: z.string().trim().min(1).max(2048),
  publisher: z.string().trim().min(1).max(256),
  /** Per-source authority classification, Zod-validated. */
  authority: AuthorityClassification,
  /** The jurisdiction this source governs. */
  jurisdiction: z.strictObject({
    name: z.string().trim().min(1).max(256),
    level: z.enum(['city', 'county', 'other']),
  }),
  /** When the source's value is current as of, when explicitly stated. */
  asOf: IsoDate.optional(),
  /** When the source was published or last revised, when explicitly stated. */
  publishedOn: IsoDate.optional(),
  url: z.string().url().optional(),
  outputSource: z.strictObject({
    sourceType: z.string().trim().min(1),
    title: z.string().trim().min(1),
    locator: z.string().trim().min(1),
    primary: z.boolean(),
  }),
});
export type ZoningSourceSpec = z.infer<typeof ZoningSourceSpec>;

/** One candidate in an ambiguous multi-match or split-zoned response. */
export const ZoningCandidate = z.strictObject({
  id: z.string().trim().min(1),
  description: z.string().trim().min(1),
});
export type ZoningCandidate = z.infer<typeof ZoningCandidate>;

/**
 * Validated shape the resolver must return.
 * split-zoned: resolver knows the parcel straddles two zones; never resolved
 * to one — a human must decide.
 */
export const ZoningResolverOutput = z
  .discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('found'),
      /** The APN the resolver actually queried.  Must equal query.apn (after
       *  normalizing dashes/whitespace) when query.apn is non-null. */
      echoApn: z.string().nullable(),
      /** The address the resolver actually queried.  Required when query.apn
       *  is null; must match query.address after normalizeAddressLine. */
      echoAddress: z.string().nullable(),
      sources: z.array(ZoningSourceSpec).min(1),
      /** Each field maps to one or more candidates, one entry per source. */
      fields: z.record(z.string(), z.array(ZoningFieldCandidate).min(1)),
    }),
    z.strictObject({
      kind: z.literal('ambiguous'),
      candidates: z.array(ZoningCandidate).min(2),
      sources: z.array(ZoningSourceSpec).default([]),
    }),
    z.strictObject({
      kind: z.literal('split-zoned'),
      description: z.string().trim().min(1),
      zones: z.array(z.string().trim().min(1)).min(2),
      sources: z.array(ZoningSourceSpec).default([]),
    }),
    z.strictObject({
      kind: z.literal('not-found'),
      searchNote: z.string().trim().min(1),
    }),
    z.strictObject({
      kind: z.literal('unavailable'),
      reason: z.string().trim().min(1),
    }),
  ])
  .superRefine((output, ctx) => {
    if (output.kind !== 'found') return;
    for (const [fieldId, candidates] of Object.entries(output.fields)) {
      candidates.forEach((candidate, index) => {
        if (candidate.sourceIndex >= output.sources.length) {
          ctx.addIssue({
            code: 'custom',
            path: ['fields', fieldId, index, 'sourceIndex'],
            message: `candidate for ${fieldId} names source ${candidate.sourceIndex}, but there are only ${output.sources.length}`,
          });
        }
      });
    }
  });
export type ZoningResolverOutput = z.infer<typeof ZoningResolverOutput>;

// ─── Adapter interface ────────────────────────────────────────────────────────

export interface ZoningPlanningResolver {
  readonly name: string;
  readonly version: string;
  resolve(query: ZoningPlanningQuery): Promise<unknown>;
}

export type ZoningPlanningQuery = {
  apn: string | null;
  address: string | null;
  jurisdiction: string;
  jurisdictionLevel: 'city' | 'county' | 'other';
  state: string | null;
  coordinates: { lat: number; lon: number } | null;
  /** Field IDs the caller actually wants; adapter may skip others. */
  requestedFieldIds: readonly string[];
};

// ─── Options ─────────────────────────────────────────────────────────────────

export interface ZoningPlanningOptions {
  resolver: ZoningPlanningResolver;
  /** Relative path to the saved PB-024 artifact. */
  locationPath: string;
  /** Required; never defaulted to wall clock. */
  retrievedOn: IsoDate;
  /** Injectable clock for EvidenceItem.recordedAt. */
  now?: () => Date;
}

// ─── Artifact and outcome types ───────────────────────────────────────────────

/** A conflict entry stored in the artifact. */
export type ZoningConflict = {
  fieldId: string;
  sourceIds: string[];
  values: string[];
  /** AuthorityClassification per source, preserved for each side. */
  authorities: string[];
  description: string;
  inStore: boolean;
};

/** A candidate rejected because its source jurisdiction did not match. */
export type RejectedCandidate = {
  fieldId: string;
  sourceIndex: number;
  sourceName: string;
  reason: string;
};

/** A field not proposed, with its reason. */
export type ZoningOutOfScopeEntry = {
  fieldId: string;
  reason: string;
};

/** Discriminated result persisted inside the artifact. */
export type ZoningPlanningResult =
  | {
      kind: 'found';
      echoApn: string | null;
      echoAddress: string | null;
      sources: ZoningSourceSpec[];
      fields: Record<string, ZoningFieldCandidate[]>;
      conflicts: ZoningConflict[];
      outOfScope: ZoningOutOfScopeEntry[];
      rejectedCandidates: RejectedCandidate[];
    }
  | { kind: 'ambiguous'; candidates: ZoningCandidate[]; sources: ZoningSourceSpec[] }
  | { kind: 'split-zoned'; description: string; zones: string[]; sources: ZoningSourceSpec[] }
  | { kind: 'not-found'; searchNote: string }
  | { kind: 'unavailable'; reason: string }
  | { kind: 'wrong-jurisdiction'; expected: string; received: string; reason: string };

/** PB-021-ready proposals. Empty for non-found outcomes. */
export type ZoningPlanningProposals = {
  taskId: string;
  sources: SourceRecord[];
  facts: ProposedFact[];
  evidence: EvidenceItem[];
  conflicts: ConflictRecord[];
  exportSources: z.infer<typeof SourceExportMetadata>[];
};

/** Return value of lookupZoningPlanning. An artifact is always published. */
export type ZoningPlanningOutcome = {
  relativePath: string;
  path: string;
  repeated: boolean;
  result: ZoningPlanningResult;
  proposals: ZoningPlanningProposals;
};

// ─── Internal Zod schemas (artifact reader) ───────────────────────────────────

const ZoningConflictZ = z.strictObject({
  fieldId: z.string().min(1),
  sourceIds: z.array(z.string()),
  values: z.array(z.string()),
  authorities: z.array(z.string()),
  description: z.string().min(1),
  inStore: z.boolean(),
});

const RejectedCandidateZ = z.strictObject({
  fieldId: z.string().min(1),
  sourceIndex: z.number().int().min(0),
  sourceName: z.string().min(1),
  reason: z.string().min(1),
});

const ZoningOutOfScopeEntryZ = z.strictObject({
  fieldId: z.string().min(1),
  reason: z.string().min(1),
});

const ZoningPlanningResultZ = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('found'),
    echoApn: z.string().nullable(),
    echoAddress: z.string().nullable(),
    sources: z.array(ZoningSourceSpec),
    fields: z.record(z.string(), z.array(ZoningFieldCandidate)),
    conflicts: z.array(ZoningConflictZ),
    outOfScope: z.array(ZoningOutOfScopeEntryZ),
    rejectedCandidates: z.array(RejectedCandidateZ),
  }),
  z.strictObject({
    kind: z.literal('ambiguous'),
    candidates: z.array(ZoningCandidate),
    sources: z.array(ZoningSourceSpec),
  }),
  z.strictObject({
    kind: z.literal('split-zoned'),
    description: z.string().min(1),
    zones: z.array(z.string().min(1)),
    sources: z.array(ZoningSourceSpec),
  }),
  z.strictObject({ kind: z.literal('not-found'), searchNote: z.string().min(1) }),
  z.strictObject({ kind: z.literal('unavailable'), reason: z.string().min(1) }),
  z.strictObject({
    kind: z.literal('wrong-jurisdiction'),
    expected: z.string().min(1),
    received: z.string(),
    reason: z.string().min(1),
  }),
]);

const ZoningPlanningArtifactZ = z.strictObject({
  formatVersion: z.literal('zoning-planning-1'),
  taskId: RequestId,
  requestSha256: z.string().regex(/^[a-f0-9]{64}$/),
  retrievedOn: IsoDate,
  resolverName: z.string().min(1),
  resolverVersion: z.string().min(1),
  result: ZoningPlanningResultZ,
});

// ─── Internal helpers ─────────────────────────────────────────────────────────

function emptyProposals(taskId: string): ZoningPlanningProposals {
  return { taskId, sources: [], facts: [], evidence: [], conflicts: [], exportSources: [] };
}

/** Normalize an APN for echo-check comparison: remove dashes and whitespace. */
function normalizeApn(apn: string): string {
  return apn.replace(/[-\s]/g, '').toUpperCase();
}

/**
 * Normalize a jurisdiction name for comparison.
 * Strips the "City of" / "Town of" prefix so "City of Example" == "Example",
 * matching how the fixture resolver and subject-location supplied-data rules
 * canonicalize names.
 */
function normalizeJurisdictionName(name: string): string {
  return stripPlacePrefix(name.trim().toLowerCase().replace(/\s+/g, ' '));
}

/**
 * Derive AuthorityLevel from the source's jurisdiction level — the final
 * internal rule recorded in docs/adr/0001-output-contract.md: city →
 * municipal, county → county, other → regional. The level stays on internal
 * SourceExportMetadata; it is never attached to a public source or finding
 * (the sponsor fixes those shapes) and never mapped onto a binding
 * AuthorityClassification.
 * Do not map to 'state': housing-element site data comes from city/county
 * housing elements, not state records.
 */
function jurisdictionLevelToAuthorityLevel(
  level: 'city' | 'county' | 'other',
): z.infer<typeof AuthorityLevel> {
  if (level === 'city') return 'municipal';
  if (level === 'county') return 'county';
  return 'regional';
}

/**
 * Validate that a source's declared jurisdiction matches the aspect expected
 * for the given field.
 * - assessor_zoning: accept county-level sources whose name matches the county
 *   aspect; when that aspect is unresolved, county-level candidates are
 *   refused (nothing to match against).
 * - All other fields: source jurisdiction name must match permittingJurisdiction.
 */
function validateSourceJurisdiction(
  spec: ZoningSourceSpec,
  fieldId: string,
  permittingAspect: AspectResolution,
  countyAspect: AspectResolution | undefined,
): { valid: boolean; reason: string } {
  const srcName = normalizeJurisdictionName(spec.jurisdiction.name);
  const srcLevel = spec.jurisdiction.level;

  const permittingValue =
    permittingAspect.outcome === 'resolved' && permittingAspect.value !== null
      ? normalizeJurisdictionName(permittingAspect.value)
      : null;

  const matchesPermitting = permittingValue !== null && srcName === permittingValue;

  if (fieldId === ASSESSOR_ZONING_FIELD && srcLevel === 'county') {
    // County-level source for assessor_zoning: accept if name matches county aspect.
    if (countyAspect?.outcome === 'resolved' && countyAspect.value !== null) {
      const countyValue = normalizeJurisdictionName(countyAspect.value);
      if (srcName === countyValue) return { valid: true, reason: '' };
      // Also accept if it matches permitting jurisdiction (county-level permitting).
      if (matchesPermitting) return { valid: true, reason: '' };
      return {
        valid: false,
        reason:
          `source jurisdiction "${spec.jurisdiction.name}" (county) matches neither ` +
          `county "${countyAspect.value}" nor permitting jurisdiction ` +
          `"${permittingAspect.value ?? '(unresolved)'}"`,
      };
    }
    // County aspect not resolved: the rule is "county-level sources matching
    // the county aspect"; with no resolved aspect there is nothing to match,
    // so the candidate is refused rather than accepted unverified.
    return {
      valid: false,
      reason:
        'PB-024 did not resolve the county aspect; a county-level source cannot be verified against it',
    };
  }

  if (matchesPermitting) return { valid: true, reason: '' };

  return {
    valid: false,
    reason:
      `source jurisdiction "${spec.jurisdiction.name}" does not match permitting ` +
      `jurisdiction "${permittingAspect.value ?? '(unresolved)'}" for field ${fieldId}`,
  };
}

function buildSourceRecord(
  spec: ZoningSourceSpec,
  sourceIndex: number,
  taskId: string,
  resolverName: string,
  retrievedOn: string,
): SourceRecord {
  const sourceId = evidenceRecordId('source', taskId, {
    resolverName,
    sourceIndex,
    citation: spec.citation,
    retrievedOn,
  });
  return SourceRecord.parse({
    sourceId,
    citation: spec.citation,
    publisher: spec.publisher,
    authority: spec.authority,
    jurisdiction: spec.jurisdiction.name,
    retrievedOn,
    ...(spec.asOf !== undefined ? { asOf: spec.asOf } : {}),
    ...(spec.publishedOn !== undefined ? { publishedOn: spec.publishedOn } : {}),
    ...(spec.url !== undefined ? { url: spec.url } : {}),
  });
}

function buildExportSource(
  spec: ZoningSourceSpec,
  sourceRecord: SourceRecord,
): z.infer<typeof SourceExportMetadata> {
  return SourceExportMetadata.parse({
    sourceId: sourceRecord.sourceId,
    output: {
      id: sourceRecord.sourceId,
      sourceType: spec.outputSource.sourceType,
      publisher: spec.publisher,
      title: spec.outputSource.title,
      locator: spec.outputSource.locator,
      primary: spec.outputSource.primary,
    },
    authorityLevel: jurisdictionLevelToAuthorityLevel(spec.jurisdiction.level),
  });
}

function buildFactAndEvidence(
  fieldId: string,
  candidate: ZoningFieldCandidate,
  source: SourceRecord,
  taskId: string,
  recordedAt: string,
  confidenceRationale: string,
): { fact: ProposedFact; evidenceItem: EvidenceItem } {
  const factId = evidenceRecordId('fact', taskId, {
    fieldId,
    sourceId: source.sourceId,
    value: candidate.value,
  });
  const fact = ProposedFact.parse({
    factId,
    value: candidate.value,
    supportingPassage: candidate.supportingPassage,
    ...(candidate.supportingLocator !== undefined
      ? { supportingLocator: candidate.supportingLocator }
      : {}),
    sourceId: source.sourceId,
    claimType: 'regulatory-standard',
    derivation: 'source-extracted-value',
  });
  const evidenceId = evidenceRecordId('evidence', taskId, { fieldId, factId });
  const evidenceItem = EvidenceItem.parse({
    evidenceId,
    subjectId: fieldId,
    fact,
    confidence: 'medium',
    confidenceRationale,
    recordedAt,
  });
  return { fact, evidenceItem };
}

/**
 * Canonical form used only to decide whether two source values actually disagree.
 * Raw values are stored verbatim; this is comparison-only.
 * overlay_zones: handled by overlaySetsEqual, not this function.
 */
function canonicalizeForConflict(fieldId: string, value: string): string {
  const field = getField(fieldId);
  if (field?.valueKind === 'number') {
    // A whole number only: parseFloat read "1,200" as 1 (code review fix).
    const n = parseNumberText(value);
    return n !== null ? String(n) : value.trim().toLowerCase();
  }
  if (field?.valueKind === 'date') return value;
  if (field?.valueKind === 'boolean') return value.trim().toLowerCase();
  return value.trim().toLowerCase();
}

/**
 * Normalize an overlay_zones JSON-array string: parse, dedupe, sort, re-serialize.
 * Applied before storing the value in facts and artifact.
 * Returns the original string unchanged if it is not a valid JSON array.
 */
function canonicalOverlayZones(value: string): string {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return value;
    if (!parsed.every((x) => typeof x === 'string')) return value;
    return JSON.stringify([...new Set(parsed as string[])].sort());
  } catch {
    return value;
  }
}

/** Compare two overlay_zones strings as sets (order and duplicates ignored). */
function overlaySetsEqual(a: string, b: string): boolean {
  try {
    const pa: unknown = JSON.parse(a);
    const pb: unknown = JSON.parse(b);
    if (!Array.isArray(pa) || !Array.isArray(pb)) return a === b;
    const sa = new Set(pa.filter((x): x is string => typeof x === 'string'));
    const sb = new Set(pb.filter((x): x is string => typeof x === 'string'));
    if (sa.size !== sb.size) return false;
    return [...sa].every((x) => sb.has(x));
  } catch {
    return a === b;
  }
}

/** Decide whether a set of values from multiple sources conflict. */
function valuesConflict(fieldId: string, values: string[]): boolean {
  if (values.length < 2) return false;
  if (fieldId === 'land_use.overlay_zones') {
    const first = values[0]!;
    return values.slice(1).some((v) => !overlaySetsEqual(first, v));
  }
  const canonicals = new Set(values.map((v) => canonicalizeForConflict(fieldId, v)));
  return canonicals.size > 1;
}

/**
 * Normalize the stored value for a field.
 * overlay_zones: sort and dedupe the JSON array.
 * All others: unchanged.
 */
function normalizeStoredValue(fieldId: string, value: string): string {
  if (fieldId === 'land_use.overlay_zones') return canonicalOverlayZones(value);
  return value;
}

/**
 * Process all valid candidates for one field.
 * Returns one fact+evidence per valid candidate plus a ConflictRecord when
 * values actually disagree.  Agreeing values from different authority classes
 * are stored but do NOT produce a ConflictRecord.
 */
function processZoningField(
  fieldId: string,
  candidates: ZoningFieldCandidate[],
  sourceRecords: SourceRecord[],
  specs: ZoningSourceSpec[],
  taskId: string,
  recordedAt: string,
  confidenceRationale: string,
): { facts: ProposedFact[]; evidence: EvidenceItem[]; conflict: ConflictRecord | null } {
  const facts: ProposedFact[] = [];
  const evidence: EvidenceItem[] = [];

  for (const candidate of candidates) {
    const source = sourceRecords[candidate.sourceIndex];
    if (source === undefined) continue;
    const stored = {
      ...candidate,
      value: normalizeStoredValue(fieldId, candidate.value),
    };
    const { fact, evidenceItem } = buildFactAndEvidence(
      fieldId,
      stored,
      source,
      taskId,
      recordedAt,
      confidenceRationale,
    );
    facts.push(fact);
    evidence.push(evidenceItem);
  }

  const rawValues = candidates.map((c) => normalizeStoredValue(fieldId, c.value));
  if (valuesConflict(fieldId, rawValues)) {
    const sortedIds = evidence.map((e) => e.evidenceId).sort();
    const conflictId = evidenceRecordId('conflict', taskId, { fieldId, evidenceIds: sortedIds });
    const authorityParts = candidates.map((c) => {
      const spec = specs[c.sourceIndex];
      const auth = spec?.authority ?? 'unknown';
      // Truncate each part: candidate values may be near their own 4096-char
      // cap, and an overflowing description would throw out of the stage and
      // publish no artifact.
      const value = normalizeStoredValue(fieldId, c.value);
      const rendered = value.length > 120 ? `${value.slice(0, 117)}…` : value;
      return `${auth}: "${rendered}"`;
    });
    const shown = authorityParts.slice(0, 4);
    const suffix =
      authorityParts.length > 4 ? ` (and ${authorityParts.length - 4} more sources)` : '';
    return {
      facts,
      evidence,
      conflict: ConflictRecord.parse({
        conflictId,
        subjectId: fieldId,
        evidenceIds: sortedIds,
        description: `${candidates.length} sources disagree on ${fieldId}: ${shown.join(' vs ')}${suffix}`,
        recordedAt,
      }),
    };
  }

  return { facts, evidence, conflict: null };
}

// ─── Main stage ───────────────────────────────────────────────────────────────

/**
 * Look up zoning and planning data and return PB-021-ready proposals.
 * Always publishes an artifact regardless of outcome kind.
 * Does not call appendEvidence; the caller stores proposals explicitly.
 */
export async function lookupZoningPlanning(
  workspacePath: string,
  taskId: string,
  options: ZoningPlanningOptions,
): Promise<ZoningPlanningOutcome> {
  if (!options || typeof options.retrievedOn !== 'string' || options.retrievedOn.trim() === '') {
    throw new Error('lookupZoningPlanning requires options with a non-empty retrievedOn ISO date.');
  }

  const { root, request } = readTaskContext(workspacePath, taskId);
  const requestSha256 = artifactHash(canonicalJson(request));
  const recordedAt = options.now ? options.now().toISOString() : options.retrievedOn;
  const requestedFieldIds = new Set(request.requestedFieldIds);

  // Read PB-024 artifact.
  const location = readSubjectLocation(workspacePath, taskId, options.locationPath);

  // permittingJurisdiction must be resolved; zoning authority is the permitting entity.
  const permittingAspect = location.result.aspects.find(
    (a) => a.aspect === 'permittingJurisdiction',
  );
  if (!permittingAspect || permittingAspect.outcome !== 'resolved') {
    return publishZoning(root, taskId, requestSha256, options, {
      kind: 'unavailable',
      reason:
        `permitting jurisdiction not resolved by PB-024 ` +
        `(outcome: ${permittingAspect?.outcome ?? 'missing'}); cannot build zoning query`,
    });
  }

  const countyAspect = location.result.aspects.find((a) => a.aspect === 'county');

  // Build query from PB-024 values.
  const query: ZoningPlanningQuery = {
    apn: location.result.apn,
    address: location.result.normalizedAddressLine,
    jurisdiction: permittingAspect.value!,
    jurisdictionLevel: permittingAspect.level ?? 'other',
    state: location.result.state,
    coordinates: location.result.coordinates,
    requestedFieldIds: [...requestedFieldIds],
  };

  // Decision table: with neither an APN nor a normalized address there is no
  // parcel identity to verify a found result against, so the stage publishes
  // unavailable instead of querying — a coordinates-only hit could be a
  // different parcel entirely.
  if (query.apn === null && query.address === null) {
    return publishZoning(root, taskId, requestSha256, options, {
      kind: 'unavailable',
      reason:
        'PB-024 produced no APN and no normalized address; cannot verify parcel identity for a zoning lookup',
    });
  }

  // Call resolver.
  let rawOutput: unknown;
  try {
    rawOutput = await options.resolver.resolve(query);
  } catch (error) {
    return publishZoning(root, taskId, requestSha256, options, {
      kind: 'unavailable',
      reason: error instanceof Error ? error.message : String(error),
    });
  }

  // Validate resolver output.
  const parsed = ZoningResolverOutput.safeParse(rawOutput);
  if (!parsed.success) {
    return publishZoning(root, taskId, requestSha256, options, {
      kind: 'unavailable',
      reason: `resolver output failed validation: ${parsed.error.issues[0]?.message ?? 'unknown'}`,
    });
  }
  const resolverOutput = parsed.data;

  // Non-found outcomes.
  if (resolverOutput.kind === 'not-found') {
    return publishZoning(root, taskId, requestSha256, options, {
      kind: 'not-found',
      searchNote: resolverOutput.searchNote,
    });
  }
  if (resolverOutput.kind === 'unavailable') {
    return publishZoning(root, taskId, requestSha256, options, {
      kind: 'unavailable',
      reason: resolverOutput.reason,
    });
  }
  if (resolverOutput.kind === 'ambiguous') {
    return publishZoning(root, taskId, requestSha256, options, {
      kind: 'ambiguous',
      candidates: resolverOutput.candidates,
      sources: resolverOutput.sources,
    });
  }
  if (resolverOutput.kind === 'split-zoned') {
    return publishZoning(root, taskId, requestSha256, options, {
      kind: 'split-zoned',
      description: resolverOutput.description,
      zones: resolverOutput.zones,
      sources: resolverOutput.sources,
    });
  }

  // found: echo check.
  const { echoApn, echoAddress } = resolverOutput;

  if (query.apn !== null) {
    // APN path: echoApn must be non-null and match after normalizing dashes/whitespace.
    if (echoApn === null || normalizeApn(echoApn) !== normalizeApn(query.apn)) {
      return publishZoning(root, taskId, requestSha256, options, {
        kind: 'wrong-jurisdiction',
        expected: query.apn,
        received: echoApn ?? '(null)',
        reason: `resolver echoed APN "${echoApn ?? '(null)'}" which does not match query APN "${query.apn}"`,
      });
    }
  } else if (query.address !== null) {
    // Address-only path: require echoed address and compare with normalizeAddressLine.
    if (echoAddress === null) {
      return publishZoning(root, taskId, requestSha256, options, {
        kind: 'wrong-jurisdiction',
        expected: query.address,
        received: '(null)',
        reason: 'resolver did not echo an address; cannot verify parcel identity',
      });
    }
    const normQueried = normalizeAddressLine(query.address).normalizedLine;
    const normEchoed = normalizeAddressLine(echoAddress).normalizedLine;
    if (normQueried === null || normEchoed === null || normQueried !== normEchoed) {
      return publishZoning(root, taskId, requestSha256, options, {
        kind: 'wrong-jurisdiction',
        expected: query.address,
        received: echoAddress,
        reason: `resolver echoed address "${echoAddress}" does not match query address "${query.address}" after normalization`,
      });
    }
  }
  // (Both-null never reaches here: unavailable was published before the
  // resolver ran, so one of the two identity checks below always executes.)

  // Process found result.
  const { proposals, artifactConflicts, outOfScope, rejectedCandidates } = processFoundZoning(
    taskId,
    resolverOutput,
    options,
    permittingAspect,
    countyAspect,
    requestedFieldIds,
    recordedAt,
  );

  const result: ZoningPlanningResult = {
    kind: 'found',
    echoApn: resolverOutput.echoApn,
    echoAddress: resolverOutput.echoAddress,
    sources: resolverOutput.sources,
    // The artifact stores the same canonical values the facts carry (sorted,
    // deduped overlay lists), so semantically identical results hash
    // identically and repeat detection holds however the resolver ordered a
    // list.
    fields: Object.fromEntries(
      Object.entries(resolverOutput.fields).map(([fieldId, candidates]) => [
        fieldId,
        candidates.map((candidate) =>
          fieldId === 'land_use.overlay_zones'
            ? { ...candidate, value: canonicalOverlayZones(candidate.value) }
            : candidate,
        ),
      ]),
    ),
    conflicts: artifactConflicts,
    outOfScope,
    rejectedCandidates,
  };
  return publishZoning(root, taskId, requestSha256, options, result, proposals);
}

// ─── Found-result processor ───────────────────────────────────────────────────

function processFoundZoning(
  taskId: string,
  resolverOutput: Extract<ZoningResolverOutput, { kind: 'found' }>,
  options: ZoningPlanningOptions,
  permittingAspect: AspectResolution,
  countyAspect: AspectResolution | undefined,
  requestedFieldIds: ReadonlySet<string>,
  recordedAt: string,
): {
  proposals: ZoningPlanningProposals;
  artifactConflicts: ZoningConflict[];
  outOfScope: ZoningOutOfScopeEntry[];
  rejectedCandidates: RejectedCandidate[];
} {
  const sourceRecords = resolverOutput.sources.map((spec, i) =>
    buildSourceRecord(spec, i, taskId, options.resolver.name, options.retrievedOn),
  );
  const exportSources = resolverOutput.sources.map((spec, i) =>
    buildExportSource(spec, sourceRecords[i]!),
  );

  const allFacts: ProposedFact[] = [];
  const allEvidence: EvidenceItem[] = [];
  const allConflicts: ConflictRecord[] = [];
  const artifactConflicts: ZoningConflict[] = [];
  const outOfScope: ZoningOutOfScopeEntry[] = [];
  const rejectedCandidates: RejectedCandidate[] = [];

  for (const [fieldId, rawCandidates] of Object.entries(resolverOutput.fields)) {
    // 1. Check known out-of-scope fields.
    if (OUT_OF_SCOPE_FIELDS.has(fieldId)) {
      outOfScope.push({ fieldId, reason: 'not in the PB-028 checklist; owner unconfirmed' });
      continue;
    }

    // 2. Check proposed-fields set.
    if (!PROPOSED_FIELDS.has(fieldId)) {
      outOfScope.push({ fieldId, reason: 'not a PB-028 field' });
      continue;
    }

    // 3. Check requestedFieldIds gate (applies to ALL proposed fields, not just housing).
    if (!requestedFieldIds.has(fieldId)) {
      outOfScope.push({ fieldId, reason: 'not requested' });
      continue;
    }

    // 4. Validate source jurisdiction per candidate.
    const validCandidates: ZoningFieldCandidate[] = [];
    for (const candidate of rawCandidates) {
      const spec = resolverOutput.sources[candidate.sourceIndex];
      if (spec === undefined) continue;
      const check = validateSourceJurisdiction(spec, fieldId, permittingAspect, countyAspect);
      if (!check.valid) {
        rejectedCandidates.push({
          fieldId,
          sourceIndex: candidate.sourceIndex,
          sourceName: spec.publisher,
          reason: check.reason,
        });
      } else {
        validCandidates.push(candidate);
      }
    }

    if (validCandidates.length === 0) {
      outOfScope.push({ fieldId, reason: 'all candidates rejected: jurisdiction mismatch' });
      continue;
    }

    // 5. Process valid candidates.
    const rationale =
      fieldId === 'land_use.assessor_zoning'
        ? 'County assessor zoning designation. Proposals are unverified assertions.'
        : 'Zoning and planning record. Proposals are unverified assertions.';

    const result = processZoningField(
      fieldId,
      validCandidates,
      sourceRecords,
      resolverOutput.sources,
      taskId,
      recordedAt,
      rationale,
    );

    allFacts.push(...result.facts);
    allEvidence.push(...result.evidence);

    if (result.conflict) {
      allConflicts.push(result.conflict);
      const conflictSpecs = validCandidates.map((c) => resolverOutput.sources[c.sourceIndex]);
      artifactConflicts.push({
        fieldId,
        sourceIds: result.facts.map((f) => f.sourceId),
        values: result.evidence.map((e) => e.fact.value),
        authorities: conflictSpecs.map((s) => s?.authority ?? 'unknown'),
        description: result.conflict.description,
        inStore: true,
      });
    }
  }

  return {
    proposals: {
      taskId,
      sources: sourceRecords,
      facts: allFacts,
      evidence: allEvidence,
      conflicts: allConflicts,
      exportSources,
    },
    artifactConflicts,
    outOfScope,
    rejectedCandidates,
  };
}

// ─── Publish helper ───────────────────────────────────────────────────────────

function publishZoning(
  root: string,
  taskId: string,
  requestSha256: string,
  options: ZoningPlanningOptions,
  result: ZoningPlanningResult,
  proposals?: ZoningPlanningProposals,
): ZoningPlanningOutcome {
  const bytes = canonicalJson({
    formatVersion: 'zoning-planning-1',
    taskId,
    requestSha256,
    retrievedOn: options.retrievedOn,
    resolverName: options.resolver.name,
    resolverVersion: options.resolver.version,
    result,
  });
  const relativePath = `research/zoning-planning/zoning-${artifactHash(bytes)}.json`;
  const { path, repeated } = publishArtifactOnce(root, relativePath, bytes);
  return {
    relativePath,
    path,
    repeated,
    result,
    proposals: proposals ?? emptyProposals(taskId),
  };
}

// ─── Verified artifact reader ─────────────────────────────────────────────────

/** Read and verify a published zoning-planning artifact. */
export function readZoningPlanning(
  workspacePath: string,
  taskId: string,
  relativePath: string,
): { taskId: string; result: ZoningPlanningResult } {
  const { root, request } = readTaskContext(workspacePath, taskId);
  const snapshot = readHashBoundArtifact(
    root,
    relativePath,
    /^research\/zoning-planning\/zoning-([a-f0-9]{64})\.json$/,
    ZoningPlanningArtifactZ,
  );
  if (
    snapshot.taskId !== taskId ||
    snapshot.requestSha256 !== artifactHash(canonicalJson(request))
  ) {
    throw new Error('zoning-planning artifact request mismatch');
  }
  return { taskId: snapshot.taskId, result: snapshot.result };
}
