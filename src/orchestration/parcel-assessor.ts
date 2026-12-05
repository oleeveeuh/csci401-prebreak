/**
 * PB-025: Parcel assessor lookup.
 *
 * Reads a PB-024 subject-location artifact, queries a county assessor resolver,
 * and proposes parcel identity, ownership, assessment, tax, and transfer facts
 * into the PB-021 evidence store.
 *
 * Why PB-025 uses ConflictRecord while PB-024 suppresses:
 *
 *   PB-024's resolver returns one resolved answer per aspect (city, county,
 *   jurisdiction). When aspects conflict it records them in the artifact only
 *   and makes no proposals, because choosing between jurisdictional authorities
 *   is a human decision that cannot be automated.
 *
 *   PB-025 deals with factual data (owner name, acreage, assessed value) where
 *   two disagreeing official sources are a data-quality issue: both values
 *   belong in the evidence store so prepareEvidenceOutput can export a
 *   ConflictingFinding with full candidate attribution rather than silently
 *   dropping one side. A conflict must never end up in remainingFieldIds.
 *
 *   The exception is assessor gross_acres vs existingFindings: those records
 *   are not stored as EvidenceItems and so cannot be referenced in a
 *   ConflictRecord.evidenceIds array. That case is suppressed and documented
 *   in the artifact and in docs/parcel-assessor.md.
 */

import { z } from 'zod';
import { IsoDate } from '../schemas/project-input.js';
import {
  type AuthorityClassification,
  ConflictRecord,
  EvidenceItem,
  ProposedFact,
  SourceRecord,
} from '../schemas/evidence.js';
import { RequestId } from '../schemas/research-request.js';
import { parseAreaToAcres, parseNumberText } from '../calculations/units.js';
import { getField } from '../schemas/field-catalog.js';
import { canonicalApn, jurisdictionKey, sameJurisdiction } from '../schemas/place-identity.js';
import {
  artifactHash,
  canonicalJson,
  publishArtifactOnce,
  readHashBoundArtifact,
  readTaskContext,
} from './task-artifacts.js';
import { evidenceRecordId, readEvidenceStore, SourceExportMetadata } from '../evidence/store.js';
import {
  normalizeAddressLine,
  readSubjectLocation,
  toStateCode,
  type SubjectLocationResult,
} from './subject-location.js';

// ─── Stage constants ─────────────────────────────────────────────────────────

const ASSESSOR_AUTHORITY = 'agency-database' as const satisfies z.infer<
  typeof AuthorityClassification
>;
const ASSESSOR_AUTHORITY_LEVEL = 'county' as const;

/**
 * Maximum relative delta before assessor gross_acres is treated as conflicting
 * with a parcel.gross_acres finding in existingFindings.
 * Judgment call; no spec basis.
 */
export const ACRES_CONFLICT_THRESHOLD = 0.05;

const REQUIRES_DOCUMENT_FIELDS = new Set(['parcel.net_acres', 'ownership.title_vesting']);
const GIS_SCOPE_FIELDS = new Set(['parcel.boundary', 'parcel.frontage']);
const PB024_CROSSCHECK_FIELDS = [
  'parcel.situs_address',
  'parcel.zip_code',
  'parcel.city',
  'parcel.state',
] as const;

// ─── Adapter types ────────────────────────────────────────────────────────────

/** One candidate value for a field, from one specific source. */
export const AssessorFieldCandidate = z.strictObject({
  /** Serialized per valueKind convention documented in docs/parcel-assessor.md. */
  value: z.string().trim().min(1).max(4096),
  /** Zero-based index into the sources[] returned by the resolver. */
  sourceIndex: z.number().int().min(0),
  supportingPassage: z.string().trim().min(1).max(8192).optional(),
  supportingLocator: z.string().trim().max(512).optional(),
});
export type AssessorFieldCandidate = z.infer<typeof AssessorFieldCandidate>;

/**
 * Source metadata the resolver supplies.
 * authority is a stage constant (agency-database) and must not appear here.
 * asOf must only be set when the source explicitly states a date; never invent
 * one from the assessment year alone.
 */
export const AssessorSourceSpec = z.strictObject({
  citation: z.string().trim().min(1).max(2048),
  publisher: z.string().trim().min(1).max(256),
  asOf: IsoDate.optional(),
  url: z.string().url().optional(),
  outputSource: z.strictObject({
    sourceType: z.string().trim().min(1),
    title: z.string().trim().min(1),
    locator: z.string().trim().min(1),
    primary: z.boolean(),
  }),
});
export type AssessorSourceSpec = z.infer<typeof AssessorSourceSpec>;

/** One candidate parcel in an ambiguous multi-match response. */
export const AssessorCandidate = z.strictObject({
  id: z.string().trim().min(1),
  description: z.string().trim().min(1),
});
export type AssessorCandidate = z.infer<typeof AssessorCandidate>;

/**
 * Validated shape the resolver must return. Parsed internally by the stage;
 * callers need not reference this type unless writing a custom resolver.
 */
export const AssessorResolverOutput = z
  .discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('found'),
      sources: z.array(AssessorSourceSpec).min(1),
      /**
       * Each field maps to one or more candidates — one entry per source.
       * When two candidates carry different values the stage writes a
       * ConflictRecord so export produces a ConflictingFinding.
       */
      fields: z.record(z.string(), z.array(AssessorFieldCandidate).min(1)),
    }),
    z.strictObject({
      kind: z.literal('ambiguous'),
      /** Multiple distinct parcels matched the query; caller must narrow. */
      candidates: z.array(AssessorCandidate).min(2),
      sources: z.array(AssessorSourceSpec).default([]),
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
    // Matching PB-026: a candidate naming a source that does not exist is
    // malformed output for the whole call, never a candidate to silently drop.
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
export type AssessorResolverOutput = z.infer<typeof AssessorResolverOutput>;

// ─── Adapter interface ────────────────────────────────────────────────────────

export interface AssessorResolver {
  readonly name: string;
  readonly version: string;
  resolve(query: AssessorQuery): Promise<unknown>;
}

export type AssessorQuery = {
  apn: string | null;
  address: string | null;
  county: string | null;
  state: string | null;
  coordinates: { lat: number; lon: number } | null;
};

// ─── Options ─────────────────────────────────────────────────────────────────

export interface ParcelAssessorOptions {
  resolver: AssessorResolver;
  /** Relative path to the saved PB-024 artifact; passed to readSubjectLocation. */
  locationPath: string;
  /**
   * Required; never defaulted to wall clock so identical inputs reproduce
   * identical artifact bytes and idempotent proposal batches. Also pinned as
   * every EvidenceItem/ConflictRecord `recordedAt`, so a re-run of the same
   * lookup re-appends cleanly instead of colliding with the earlier records
   * (same rule as PB-026 and PB-027).
   */
  retrievedOn: IsoDate;
}

// ─── Artifact and outcome types ───────────────────────────────────────────────

/** A conflict entry persisted in the artifact. */
export type ParcelConflict = {
  fieldId: string;
  sourceIds: string[];
  values: string[];
  description: string;
  /** true when a ConflictRecord was also written to the EvidenceBatch. */
  inStore: boolean;
};

/** A field the adapter returned but the stage did not propose, with its reason. */
export type OutOfScopeEntry = {
  fieldId: string;
  reason: string;
};

/** Discriminated result persisted inside the published artifact. */
export type ParcelAssessorResult =
  | {
      kind: 'found';
      /** Validated sources exactly as returned by the resolver. */
      sources: AssessorSourceSpec[];
      /** Validated field candidates exactly as returned by the resolver. */
      fields: Record<string, AssessorFieldCandidate[]>;
      conflicts: ParcelConflict[];
      outOfScope: OutOfScopeEntry[];
    }
  | { kind: 'ambiguous'; candidates: AssessorCandidate[]; sources: AssessorSourceSpec[] }
  | { kind: 'not-found'; searchNote: string }
  | { kind: 'unavailable'; reason: string };

/**
 * PB-021-ready proposals. Empty arrays for non-found outcomes.
 * conflicts is included so the caller can pass one batch to appendEvidence.
 */
export type ParcelAssessorProposals = {
  taskId: string;
  sources: SourceRecord[];
  facts: ProposedFact[];
  evidence: EvidenceItem[];
  conflicts: ConflictRecord[];
  exportSources: z.infer<typeof SourceExportMetadata>[];
};

/**
 * Return value of lookupParcelAssessor.
 * An artifact is always published for every outcome kind, like SubjectLocationOutcome.
 */
export type ParcelAssessorOutcome = {
  relativePath: string;
  path: string;
  repeated: boolean;
  result: ParcelAssessorResult;
  proposals: ParcelAssessorProposals;
};

// ─── Internal Zod schemas (artifact reader) ───────────────────────────────────

const ParcelConflictZ = z.strictObject({
  fieldId: z.string().min(1),
  sourceIds: z.array(z.string()),
  values: z.array(z.string()),
  description: z.string().min(1),
  inStore: z.boolean(),
});

const OutOfScopeEntryZ = z.strictObject({
  fieldId: z.string().min(1),
  reason: z.string().min(1),
});

const ParcelAssessorResultZ = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('found'),
    sources: z.array(AssessorSourceSpec),
    fields: z.record(z.string(), z.array(AssessorFieldCandidate)),
    conflicts: z.array(ParcelConflictZ),
    outOfScope: z.array(OutOfScopeEntryZ),
  }),
  z.strictObject({
    kind: z.literal('ambiguous'),
    candidates: z.array(AssessorCandidate),
    sources: z.array(AssessorSourceSpec),
  }),
  z.strictObject({
    kind: z.literal('not-found'),
    searchNote: z.string().min(1),
  }),
  z.strictObject({
    kind: z.literal('unavailable'),
    reason: z.string().min(1),
  }),
]);

const ParcelAssessorArtifactZ = z.strictObject({
  formatVersion: z.literal('parcel-assessor-1'),
  taskId: RequestId,
  requestSha256: z.string().regex(/^[a-f0-9]{64}$/),
  retrievedOn: IsoDate,
  resolverName: z.string().min(1),
  resolverVersion: z.string().min(1),
  result: ParcelAssessorResultZ,
});

// ─── Internal helpers ─────────────────────────────────────────────────────────

function emptyProposals(taskId: string): ParcelAssessorProposals {
  return { taskId, sources: [], facts: [], evidence: [], conflicts: [], exportSources: [] };
}

function buildSourceRecord(
  spec: AssessorSourceSpec,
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
    authority: ASSESSOR_AUTHORITY,
    retrievedOn,
    ...(spec.asOf !== undefined ? { asOf: spec.asOf } : {}),
    ...(spec.url !== undefined ? { url: spec.url } : {}),
  });
}

function buildExportSource(
  spec: AssessorSourceSpec,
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
    authorityLevel: ASSESSOR_AUTHORITY_LEVEL,
  });
}

function buildFactAndEvidence(
  fieldId: string,
  candidate: AssessorFieldCandidate,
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
  // parcel.gross_acres: assessors report acreage; normalize so readAssemblageAcres
  // can sum without depending on the GIS layer being present. Square feet and
  // hectares convert; text that is not one number and one unit gets no
  // normalized value (readAssemblageAcres then reports missing-value).
  const grossAcres = fieldId === 'parcel.gross_acres' ? parseAreaToAcres(candidate.value) : null;
  const fact = ProposedFact.parse({
    factId,
    value: candidate.value,
    ...(grossAcres !== null ? { normalizedValue: { numeric: grossAcres, unit: 'acre' } } : {}),
    supportingPassage: candidate.supportingPassage ?? `${fieldId} from ${source.publisher}`,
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
 * Canonical form used only to decide whether two source values truly disagree.
 * Raw values are still stored in facts/evidence; this is comparison-only.
 *
 * - parcel.gross_acres: compare as acres, so "0.5" == "21,780 sq ft"
 * - number fields: compare numerically so "2.30" == "2.3" and "1,200" == "1200"
 *   (text that is not a whole number compares as trimmed lowercase text)
 * - date fields:   compare exact strings — assessor dates must be identical
 * - parcel.apn:     separators and case ignored ("0123-456-789" == "0123456789"),
 *   leading zeros kept (see canonicalApn) (code review fix)
 * - parcel.county / parcel.city: "County of Fresno" == "Fresno County" ==
 *   "Fresno Co.", "City of Sanger" == "Sanger" (see jurisdictionIdentity)
 *   (code review fix)
 * - all others:    trim whitespace and lowercase (catches "Smith" vs "SMITH ")
 *
 * For field IDs not in the catalog the fallback is trim+lowercase, which is
 * conservative: it avoids false conflicts from whitespace/case but still
 * detects genuine value differences.
 */
function canonicalizeForConflict(fieldId: string, value: string): string {
  const field = getField(fieldId);
  if (fieldId === 'parcel.apn') return canonicalApn(value);
  if (fieldId === 'parcel.county') return jurisdictionKey(value, 'county');
  if (fieldId === 'parcel.city') return jurisdictionKey(value, 'city');
  if (fieldId === 'parcel.gross_acres') {
    const acres = parseAreaToAcres(value);
    if (acres !== null) return String(acres);
  }
  if (field?.valueKind === 'number') {
    const n = parseNumberText(value);
    return n !== null ? String(n) : value.trim().toLowerCase();
  }
  if (field?.valueKind === 'date') return value;
  return value.trim().toLowerCase();
}

/** The longest disputed value quoted in a conflict description. */
const QUOTED_VALUE_CHARS = 200;
/** ConflictRecord.description's limit. */
const DESCRIPTION_CHARS = 4096;

/** Describe a disagreement within the record's limit, however long the values. */
function describeConflict(sourceCount: number, fieldId: string, values: string[]): string {
  const quoted = values.map((value) =>
    value.length > QUOTED_VALUE_CHARS ? `${value.slice(0, QUOTED_VALUE_CHARS)}…` : value,
  );
  const text = `${sourceCount} official sources disagree on ${fieldId}: ${quoted.join(' vs ')}`;
  return text.length > DESCRIPTION_CHARS ? `${text.slice(0, DESCRIPTION_CHARS - 1)}…` : text;
}

/**
 * Process all candidates for one field.
 * Returns one fact+evidence per candidate plus a ConflictRecord when values disagree.
 */
function processField(
  fieldId: string,
  candidates: AssessorFieldCandidate[],
  sourceRecords: SourceRecord[],
  taskId: string,
  recordedAt: string,
  confidenceRationale: string,
): { facts: ProposedFact[]; evidence: EvidenceItem[]; conflict: ConflictRecord | null } {
  const facts: ProposedFact[] = [];
  const evidence: EvidenceItem[] = [];
  // Values that produced evidence, by evidence id: a candidate whose source
  // is missing records nothing, and a repeated row (same source, same value)
  // is the same evidence, so neither can make a conflict on its own.
  const recorded = new Map<string, string>();
  for (const candidate of candidates) {
    const source = sourceRecords[candidate.sourceIndex];
    if (source === undefined) continue;
    const { fact, evidenceItem } = buildFactAndEvidence(
      fieldId,
      candidate,
      source,
      taskId,
      recordedAt,
      confidenceRationale,
    );
    if (recorded.has(evidenceItem.evidenceId)) continue;
    recorded.set(evidenceItem.evidenceId, candidate.value);
    facts.push(fact);
    evidence.push(evidenceItem);
  }
  const uniqueValues = new Set(
    [...recorded.values()].map((value) => canonicalizeForConflict(fieldId, value)),
  );
  if (uniqueValues.size > 1) {
    const sortedIds = [...recorded.keys()].sort();
    const conflictId = evidenceRecordId('conflict', taskId, { fieldId, evidenceIds: sortedIds });
    return {
      facts,
      evidence,
      conflict: ConflictRecord.parse({
        conflictId,
        subjectId: fieldId,
        evidenceIds: sortedIds,
        description: describeConflict(recorded.size, fieldId, [...uniqueValues]),
        recordedAt,
      }),
    };
  }
  return { facts, evidence, conflict: null };
}

function getPb024Value(fieldId: string, locationResult: SubjectLocationResult): string | null {
  if (fieldId === 'parcel.situs_address') return locationResult.normalizedAddressLine;
  if (fieldId === 'parcel.zip_code') return locationResult.components?.postalCode ?? null;
  if (fieldId === 'parcel.city') {
    const aspect = locationResult.aspects.find((a) => a.aspect === 'city');
    return aspect?.outcome === 'resolved' ? (aspect.value ?? null) : null;
  }
  if (fieldId === 'parcel.state') return locationResult.state;
  return null;
}

function matchesPb024(fieldId: string, assessorValue: string, pb024Value: string): boolean {
  if (fieldId === 'parcel.situs_address') {
    const norm = normalizeAddressLine(assessorValue).normalizedLine;
    return norm !== null && norm === pb024Value;
  }
  if (fieldId === 'parcel.zip_code') {
    return assessorValue.slice(0, 5) === pb024Value.slice(0, 5);
  }
  if (fieldId === 'parcel.city') {
    // "City of Sanger" on the roll is PB-024's "Sanger" (code review fix).
    return sameJurisdiction(
      { name: assessorValue, level: 'city' },
      { name: pb024Value, level: 'city' },
    );
  }
  if (fieldId === 'parcel.state') {
    const a = toStateCode(assessorValue);
    const b = toStateCode(pb024Value);
    return a !== null && b !== null && a === b;
  }
  return true;
}

// ─── Main stage ───────────────────────────────────────────────────────────────

/**
 * Look up parcel assessor data and return PB-021-ready proposals.
 * Always publishes an artifact regardless of outcome kind.
 * Does not call appendEvidence; the caller stores proposals explicitly.
 */
export async function lookupParcelAssessor(
  workspacePath: string,
  taskId: string,
  options: ParcelAssessorOptions,
): Promise<ParcelAssessorOutcome> {
  if (!options || typeof options.retrievedOn !== 'string' || options.retrievedOn.trim() === '') {
    throw new Error('lookupParcelAssessor requires options with a non-empty retrievedOn ISO date.');
  }

  const { root, request } = readTaskContext(workspacePath, taskId);
  const requestSha256 = artifactHash(canonicalJson(request));
  const recordedAt = options.retrievedOn;

  // Read PB-024 artifact.
  const location = readSubjectLocation(workspacePath, taskId, options.locationPath);

  // County must be resolved; without it we cannot build a useful query.
  const countyAspect = location.result.aspects.find((a) => a.aspect === 'county');
  if (!countyAspect || countyAspect.outcome !== 'resolved') {
    return publish(root, taskId, requestSha256, options, {
      kind: 'unavailable',
      reason: `county not resolved by PB-024 (outcome: ${countyAspect?.outcome ?? 'missing'}); cannot build assessor query`,
    });
  }

  // Build query from PB-024 values.
  const query: AssessorQuery = {
    apn: location.result.apn,
    address: location.result.normalizedAddressLine,
    county: countyAspect.value,
    state: location.result.state,
    coordinates: location.result.coordinates,
  };

  // Assessor lookup requires at least APN or address.
  if (query.apn === null && query.address === null) {
    return publish(root, taskId, requestSha256, options, {
      kind: 'unavailable',
      reason: 'PB-024 produced neither an APN nor a normalized address; cannot query assessor',
    });
  }

  // Call resolver.
  let rawOutput: unknown;
  try {
    rawOutput = await options.resolver.resolve(query);
  } catch (error) {
    return publish(root, taskId, requestSha256, options, {
      kind: 'unavailable',
      reason: error instanceof Error ? error.message : String(error),
    });
  }

  // Validate resolver output.
  const parsed = AssessorResolverOutput.safeParse(rawOutput);
  if (!parsed.success) {
    return publish(root, taskId, requestSha256, options, {
      kind: 'unavailable',
      reason: `resolver output failed validation: ${parsed.error.issues[0]?.message ?? 'unknown'}`,
    });
  }
  const resolverOutput = parsed.data;

  // Non-found outcomes: publish artifact, return empty proposals.
  if (resolverOutput.kind === 'not-found') {
    return publish(root, taskId, requestSha256, options, {
      kind: 'not-found',
      searchNote: resolverOutput.searchNote,
    });
  }
  if (resolverOutput.kind === 'unavailable') {
    return publish(root, taskId, requestSha256, options, {
      kind: 'unavailable',
      reason: resolverOutput.reason,
    });
  }
  if (resolverOutput.kind === 'ambiguous') {
    return publish(root, taskId, requestSha256, options, {
      kind: 'ambiguous',
      candidates: resolverOutput.candidates,
      sources: resolverOutput.sources,
    });
  }

  // Found: process all fields.
  const { proposals, artifactConflicts, outOfScope } = processFound(
    root,
    taskId,
    request,
    location.result,
    resolverOutput,
    options,
    recordedAt,
  );

  const result: ParcelAssessorResult = {
    kind: 'found',
    sources: resolverOutput.sources,
    fields: resolverOutput.fields,
    conflicts: artifactConflicts,
    outOfScope,
  };
  return publish(root, taskId, requestSha256, options, result, proposals);
}

// ─── Found-result processor ───────────────────────────────────────────────────

function processFound(
  root: string,
  taskId: string,
  request: ReturnType<typeof readTaskContext>['request'],
  locationResult: SubjectLocationResult,
  resolverOutput: Extract<AssessorResolverOutput, { kind: 'found' }>,
  options: ParcelAssessorOptions,
  recordedAt: string,
): {
  proposals: ParcelAssessorProposals;
  artifactConflicts: ParcelConflict[];
  outOfScope: OutOfScopeEntry[];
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
  const artifactConflicts: ParcelConflict[] = [];
  const outOfScope: OutOfScopeEntry[] = [];

  // Only requested fields may be proposed: PB-021 rejects a batch with
  // evidence outside the task's scope, and a real assessor returns its whole
  // record. Fields with a more specific reason (customer document, PB-026)
  // stay in so the loop below records that reason instead.
  const requested = new Set(request.requestedFieldIds);
  const fields: typeof resolverOutput.fields = {};
  for (const [fieldId, candidates] of Object.entries(resolverOutput.fields)) {
    if (
      requested.has(fieldId) ||
      REQUIRES_DOCUMENT_FIELDS.has(fieldId) ||
      GIS_SCOPE_FIELDS.has(fieldId)
    )
      fields[fieldId] = candidates;
    else outOfScope.push({ fieldId, reason: 'not requested by this task' });
  }

  function collect(
    result: ReturnType<typeof processField>,
    fieldId: string,
    extraConflictNote?: string,
  ): void {
    allFacts.push(...result.facts);
    allEvidence.push(...result.evidence);
    if (result.conflict) {
      allConflicts.push(result.conflict);
      artifactConflicts.push({
        fieldId,
        sourceIds: result.facts.map((f) => f.sourceId),
        values: result.evidence.map((e) => e.fact.value),
        description:
          extraConflictNote !== undefined
            ? `${result.conflict.description} ${extraConflictNote}`
            : result.conflict.description,
        inStore: true,
      });
    }
  }

  // Standard fields (not cross-check, not gross_acres).
  for (const [fieldId, candidates] of Object.entries(fields)) {
    if (REQUIRES_DOCUMENT_FIELDS.has(fieldId)) {
      outOfScope.push({ fieldId, reason: 'requires a customer document' });
      continue;
    }
    if (GIS_SCOPE_FIELDS.has(fieldId)) {
      outOfScope.push({ fieldId, reason: 'belongs to PB-026 GIS' });
      continue;
    }
    const isCrossCheck = (PB024_CROSSCHECK_FIELDS as readonly string[]).includes(fieldId);
    if (isCrossCheck || fieldId === 'parcel.gross_acres') continue;

    const rationale =
      fieldId === 'ownership.vesting_owner'
        ? 'County assessor owner of record, not title vesting. Proposals are unverified assertions.'
        : 'County assessor record. Proposals are unverified assertions.';
    collect(
      processField(fieldId, candidates, sourceRecords, taskId, recordedAt, rationale),
      fieldId,
    );
  }

  // gross_acres: cross-check against existingFindings.
  const grossCandidates = fields['parcel.gross_acres'];
  if (grossCandidates !== undefined) {
    const existing = request.existingFindings.find(
      (
        f,
      ): f is typeof f & {
        status: 'evidenced' | 'derived';
        value: { kind: 'number'; value: number };
      } =>
        f.fieldId === 'parcel.gross_acres' &&
        (f.status === 'evidenced' || f.status === 'derived') &&
        'value' in f &&
        (f as { value?: { kind?: string } }).value?.kind === 'number',
    );
    const existingAcres =
      existing !== undefined
        ? (existing as unknown as { value: { kind: 'number'; value: number } }).value.value
        : null;

    if (existingAcres !== null) {
      const conflicting = grossCandidates.find((c) => {
        const n = parseAreaToAcres(c.value);
        return (
          n !== null &&
          existingAcres !== 0 &&
          Math.abs(n - existingAcres) / existingAcres > ACRES_CONFLICT_THRESHOLD
        );
      });
      if (conflicting !== undefined) {
        outOfScope.push({
          fieldId: 'parcel.gross_acres',
          reason:
            `assessor value (${conflicting.value}) conflicts with existingFindings value (${existingAcres}) ` +
            `by more than ${ACRES_CONFLICT_THRESHOLD * 100}%. Cannot write ConflictRecord because ` +
            `existingFindings are not evidence records; see docs/parcel-assessor.md.`,
        });
        artifactConflicts.push({
          fieldId: 'parcel.gross_acres',
          sourceIds: grossCandidates.map((c) => sourceRecords[c.sourceIndex]?.sourceId ?? ''),
          values: [String(existingAcres), conflicting.value],
          description:
            `Assessor gross_acres (${conflicting.value}) conflicts with existing finding ` +
            `(${existingAcres}) by more than ${ACRES_CONFLICT_THRESHOLD * 100}%. ` +
            `ConflictRecord not written (existingFindings limitation).`,
          inStore: false,
        });
      } else {
        collect(
          processField(
            'parcel.gross_acres',
            grossCandidates,
            sourceRecords,
            taskId,
            recordedAt,
            'County assessor gross acreage. Proposals are unverified assertions.',
          ),
          'parcel.gross_acres',
        );
      }
    } else {
      collect(
        processField(
          'parcel.gross_acres',
          grossCandidates,
          sourceRecords,
          taskId,
          recordedAt,
          'County assessor gross acreage. Proposals are unverified assertions.',
        ),
        'parcel.gross_acres',
      );
    }
  }

  // PB-024 cross-check fields.
  const store = readEvidenceStore(root, taskId);

  for (const fieldId of PB024_CROSSCHECK_FIELDS) {
    const candidates = fields[fieldId];
    if (candidates === undefined || candidates.length === 0) continue;

    const rationale =
      'County assessor record; cross-checked against PB-024 subject-location normalization.';
    const result = processField(fieldId, candidates, sourceRecords, taskId, recordedAt, rationale);

    // Always store the assessor's facts and evidence.
    allFacts.push(...result.facts);
    allEvidence.push(...result.evidence);

    // Assessor-internal conflict (multiple sources disagree with each other).
    if (result.conflict) {
      allConflicts.push(result.conflict);
      artifactConflicts.push({
        fieldId,
        sourceIds: result.facts.map((f) => f.sourceId),
        values: result.evidence.map((e) => e.fact.value),
        description: result.conflict.description,
        inStore: true,
      });
    }

    // Cross-check against PB-024.
    const pb024Value = getPb024Value(fieldId, locationResult);
    if (pb024Value === null) continue; // PB-024 has no value; no cross-check needed.

    // Every candidate is checked: a second candidate that disagrees while
    // the first agrees is exactly the conflict this cross-check exists to
    // record.
    const disagreeing = candidates.filter((c) => !matchesPb024(fieldId, c.value, pb024Value));
    if (disagreeing.length === 0) continue;
    const disagreeingEvidence = result.evidence.filter((e) =>
      disagreeing.some((c) => e.fact.value === c.value),
    );

    // Disagreement found.
    const pb024Item = store.evidence.find((e) => e.subjectId === fieldId);
    if (pb024Item !== undefined) {
      // Both sides are in the store; write a ConflictRecord covering the
      // PB-024 evidence and the disagreeing candidates (candidates that agree
      // with PB-024 are not attributed as dissenting sources).
      const allIds = [pb024Item.evidenceId, ...disagreeingEvidence.map((e) => e.evidenceId)].sort();
      const conflictId = evidenceRecordId('conflict', taskId, { fieldId, evidenceIds: allIds });
      const xConflict = ConflictRecord.parse({
        conflictId,
        subjectId: fieldId,
        evidenceIds: allIds,
        description:
          `Assessor ${fieldId} candidates disagree with PB-024 normalized value (${pb024Value}): ` +
          `${disagreeing.map((c) => c.value).join(', ')} (${disagreeing.length} of ` +
          `${candidates.length} candidates).`,
        recordedAt: options.retrievedOn,
      });
      allConflicts.push(xConflict);
      artifactConflicts.push({
        fieldId,
        sourceIds: [pb024Item.fact.sourceId, ...disagreeingEvidence.map((e) => e.fact.sourceId)],
        values: [pb024Value, ...disagreeing.map((c) => c.value)],
        description: xConflict.description,
        inStore: true,
      });
    } else {
      // PB-024 evidence not in store (proposals not yet persisted).
      // Record in artifact only; no ConflictRecord is written.
      artifactConflicts.push({
        fieldId,
        sourceIds: disagreeingEvidence.map((e) => e.fact.sourceId),
        values: [pb024Value, ...disagreeing.map((c) => c.value)],
        description:
          `Assessor ${fieldId} candidates disagree with PB-024 value (${pb024Value}): ` +
          `${disagreeing.map((c) => c.value).join(', ')} (${disagreeing.length} of ` +
          `${candidates.length} candidates). ` +
          `PB-024 evidence not found in store; conflict recorded in artifact only. ` +
          `Call appendEvidence with PB-024 proposals before lookupParcelAssessor to enable full ConflictRecord.`,
        inStore: false,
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
  };
}

// ─── Publish helper ───────────────────────────────────────────────────────────

function publish(
  root: string,
  taskId: string,
  requestSha256: string,
  options: ParcelAssessorOptions,
  result: ParcelAssessorResult,
  proposals?: ParcelAssessorProposals,
): ParcelAssessorOutcome {
  const bytes = canonicalJson({
    formatVersion: 'parcel-assessor-1',
    taskId,
    requestSha256,
    retrievedOn: options.retrievedOn,
    resolverName: options.resolver.name,
    resolverVersion: options.resolver.version,
    result,
  });
  const relativePath = `research/parcel-assessor/assessor-${artifactHash(bytes)}.json`;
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

/** Read and verify a published parcel-assessor artifact. */
export function readParcelAssessor(
  workspacePath: string,
  taskId: string,
  relativePath: string,
): {
  taskId: string;
  result: ParcelAssessorResult;
  /** The resolver identity and retrieval date the verified artifact records. */
  resolverName: string;
  resolverVersion: string;
  retrievedOn: IsoDate;
} {
  const { root, request } = readTaskContext(workspacePath, taskId);
  const snapshot = readHashBoundArtifact(
    root,
    relativePath,
    /^research\/parcel-assessor\/assessor-([a-f0-9]{64})\.json$/,
    ParcelAssessorArtifactZ,
  );
  if (snapshot.taskId !== taskId || snapshot.requestSha256 !== artifactHash(canonicalJson(request)))
    throw new Error('parcel-assessor artifact request mismatch');
  return {
    taskId: snapshot.taskId,
    result: snapshot.result,
    resolverName: snapshot.resolverName,
    resolverVersion: snapshot.resolverVersion,
    retrievedOn: snapshot.retrievedOn,
  };
}
