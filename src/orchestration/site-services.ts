/**
 * PB-027: physical conditions and services lookup.
 *
 * Reads a PB-024 subject-location artifact, asks an injected services
 * resolver about utilities, public services, access, and site conditions,
 * and turns supported answers into PB-021-ready evidence proposals. It
 * follows the PB-025/PB-026 stage pattern: every outcome publishes an
 * artifact, and the caller stores the proposals.
 *
 * Two rules shape this stage:
 *
 * 1. Availability is not capacity. A service-area map or provider record can
 *    show a parcel can be served (`services.water_service`). Only a will-serve
 *    letter or a capacity study can confirm capacity (`services.water_capacity`).
 *    A capacity field answered by any other kind of source becomes
 *    `requires-document`, and no evidence is proposed for it.
 * 2. Every requested field gets an explicit outcome: supported (with
 *    evidence), not-found, unavailable, requires-document, or unknown, each
 *    with a reason. Nothing a task asked for silently disappears.
 *
 * Parcel identity uses PB-026's rule (APN or boundary, never a point alone).
 * No network access happens here: resolvers are injected adapters, and tests
 * and the demo use scripts/fixture-services.mjs.
 */
import { z } from 'zod';
import { IsoDate } from '../schemas/project-input.js';
import { ConflictRecord, EvidenceItem, ProposedFact, SourceRecord } from '../schemas/evidence.js';
import { AuthorityLevel, getField, type ValueKind } from '../schemas/field-catalog.js';
import { RequestId } from '../schemas/research-request.js';
import { evidenceRecordId, readEvidenceStore, SourceExportMetadata } from '../evidence/store.js';
import {
  artifactHash,
  canonicalJson,
  publishArtifactOnce,
  readHashBoundArtifact,
  readTaskContext,
} from './task-artifacts.js';
import { readSubjectLocation } from './subject-location.js';
import {
  GIS_FIELDS,
  GIS_NUMBER_TOLERANCE,
  invalidValueReason,
  ParcelMatch,
  parcelMatchProblem,
} from './site-gis.js';

// ─── Scope ───────────────────────────────────────────────────────────────────

/** Whether a field is answered by a service-area record, needs capacity proof, or needs the site. */
export type ServicesFieldGroup = 'service' | 'capacity' | 'site-condition' | 'environmental';

/** The catalog fields PB-027 answers, with the group that decides which sources can support them. */
export const SERVICES_FIELDS: Readonly<Record<string, ServicesFieldGroup>> = {
  // Utilities and public services: who serves the parcel and whether it is in the service area.
  'services.water_provider': 'service',
  'services.water_service': 'service',
  'services.sewer_provider': 'service',
  'services.sewer_service': 'service',
  'services.stormwater': 'service',
  'services.electric': 'service',
  'services.gas': 'service',
  'services.telecom': 'service',
  'services.fire': 'service',
  'services.police': 'service',
  'services.schools': 'service',
  'services.refuse': 'service',
  // Capacity: confirmed only by a will-serve letter or capacity study.
  'services.water_capacity': 'capacity',
  'services.sewer_capacity': 'capacity',
  'services.electric_capacity': 'capacity',
  // Access, roads, utilities on the site, encroachments.
  'physical.site_access': 'site-condition',
  'physical.road_conditions': 'site-condition',
  'physical.utility_poles': 'site-condition',
  'physical.overhead_lines': 'site-condition',
  'physical.underground_lines': 'site-condition',
  'physical.pipelines': 'site-condition',
  'physical.wells_or_septic': 'site-condition',
  'physical.encroachments': 'site-condition',
  'physical.trees': 'site-condition',
  // Environmental conditions not covered by a GIS layer.
  'physical.geotechnical': 'environmental',
  'physical.drainage': 'environmental',
  'physical.protected_species': 'environmental',
  'physical.cultural': 'environmental',
  'physical.air_quality': 'environmental',
};

/** What kind of source a resolver cites. This decides which fields it can support. */
export const SERVICES_SOURCE_KINDS = [
  /** A provider's service-area or district map: shows who serves the parcel, not capacity. */
  'service-area-map',
  /** A provider's own records: provider, service status, mapped lines and poles. */
  'provider-record',
  /** A letter from the provider committing to serve the project: confirms capacity. */
  'will-serve-letter',
  /** An engineering capacity study for the project or area: confirms capacity. */
  'capacity-study',
  /** A site survey, inspection, or photographs. */
  'site-survey',
  /** A recorded or published public record (permits, inspections, right-of-way files). */
  'public-record',
  /** A published statewide or regional dataset (habitat, cultural, air district). */
  'dataset',
] as const;
export const ServicesSourceKind = z.enum(SERVICES_SOURCE_KINDS);
export type ServicesSourceKind = z.infer<typeof ServicesSourceKind>;

/** Which source kinds can support each group. Anything else makes the field `requires-document`. */
export const SUPPORTING_SOURCE_KINDS: Readonly<
  Record<ServicesFieldGroup, readonly ServicesSourceKind[]>
> = {
  service: ['service-area-map', 'provider-record', 'will-serve-letter', 'public-record', 'dataset'],
  capacity: ['will-serve-letter', 'capacity-study'],
  'site-condition': ['site-survey', 'public-record', 'provider-record'],
  environmental: ['site-survey', 'public-record', 'dataset'],
};

/** The documents to ask for when a group cannot be answered from what was found. */
const DOCUMENTS_FOR: Readonly<Record<ServicesFieldGroup, string[]>> = {
  service: ['provider service-area confirmation'],
  capacity: ['will-serve letter or capacity study from the provider'],
  'site-condition': ['site survey or site photographs'],
  environmental: ['site-specific report (geotechnical, biological, or cultural, as applicable)'],
};

/** The default outcome for a requested field no source answered. */
function defaultOutcome(group: ServicesFieldGroup): {
  outcome: FieldOutcomeStatus;
  reason: string;
} {
  if (group === 'capacity') {
    return {
      outcome: 'requires-document',
      reason: 'capacity is confirmed only by a will-serve letter or capacity study',
    };
  }
  if (group === 'site-condition') {
    return {
      outcome: 'requires-document',
      reason: 'site conditions need a site survey or photographs',
    };
  }
  return { outcome: 'unknown', reason: 'no source answered this field' };
}

// The agreement tolerance is PB-026's: one number, so the GIS and services
// stages can never disagree about whether two values conflict for the same
// evidence store.
const NUMBER_TOLERANCE = GIS_NUMBER_TOLERANCE;

// ─── Resolver contract ───────────────────────────────────────────────────────

export const ServicesSourceSpec = z.strictObject({
  citation: z.string().trim().min(1).max(2048),
  publisher: z.string().trim().min(1).max(256),
  kind: ServicesSourceKind,
  authorityLevel: AuthorityLevel,
  url: z.string().url().optional(),
  /** Set only when the source states a date for its content; never invented. */
  asOf: IsoDate.optional(),
  outputSource: z.strictObject({
    sourceType: z.string().trim().min(1),
    title: z.string().trim().min(1),
    locator: z.string().trim().min(1),
    primary: z.boolean(),
  }),
});
export type ServicesSourceSpec = z.infer<typeof ServicesSourceSpec>;

/** One answer for one field. */
export const ServicesFinding = z.strictObject({
  fieldId: z.string().trim().min(1),
  outcome: z.enum(['supported', 'not-found', 'unavailable', 'requires-document']),
  /** The source the answer comes from; required for `supported`. */
  sourceIndex: z.number().int().min(0).optional(),
  /** How the source was tied to the parcel; required for `supported`. */
  parcelMatch: ParcelMatch.optional(),
  /** Serialized by the field's value kind, as in PB-026; only for `supported`. */
  value: z.string().trim().min(1).max(4096).optional(),
  unit: z.string().trim().min(1).max(64).optional(),
  supportingPassage: z.string().trim().min(1).max(8192).optional(),
  supportingLocator: z.string().trim().max(512).optional(),
  /** Why the answer is not supported, or extra detail. */
  note: z.string().trim().min(1).max(2048).optional(),
  /** For `requires-document`: the documents that would answer it. */
  requestedDocuments: z.array(z.string().trim().min(1).max(256)).optional(),
});
export type ServicesFinding = z.infer<typeof ServicesFinding>;

export const ServicesResolverOutput = z
  .discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('found'),
      sources: z.array(ServicesSourceSpec).default([]),
      findings: z.array(ServicesFinding).min(1),
    }),
    z.strictObject({
      kind: z.literal('ambiguous'),
      candidates: z
        .array(
          z.strictObject({ id: z.string().trim().min(1), description: z.string().trim().min(1) }),
        )
        .min(2),
    }),
    z.strictObject({ kind: z.literal('not-found'), searchNote: z.string().trim().min(1) }),
    z.strictObject({ kind: z.literal('unavailable'), reason: z.string().trim().min(1) }),
  ])
  .superRefine((output, ctx) => {
    if (output.kind !== 'found') return;
    output.findings.forEach((finding, index) => {
      const at = (key: string) => ['findings', index, key];
      if (finding.sourceIndex !== undefined && finding.sourceIndex >= output.sources.length) {
        ctx.addIssue({
          code: 'custom',
          path: at('sourceIndex'),
          message: `finding for ${finding.fieldId} names source ${finding.sourceIndex}, but there are ${output.sources.length}`,
        });
      }
      if (finding.outcome === 'supported') {
        for (const key of ['sourceIndex', 'parcelMatch', 'value'] as const) {
          if (finding[key] === undefined) {
            ctx.addIssue({
              code: 'custom',
              path: at(key),
              message: `a supported finding for ${finding.fieldId} needs ${key}`,
            });
          }
        }
      } else if (finding.value !== undefined) {
        // An unsupported answer must not carry a value: "unavailable" never becomes a reading.
        ctx.addIssue({
          code: 'custom',
          path: at('value'),
          message: `a ${finding.outcome} finding for ${finding.fieldId} must not carry a value`,
        });
      }
    });
  });
export type ServicesResolverOutput = z.infer<typeof ServicesResolverOutput>;

export type ServicesQuery = {
  apn: string | null;
  address: string | null;
  county: string | null;
  state: string | null;
  coordinates: { lat: number; lon: number } | null;
  fieldIds: string[];
};

export interface ServicesResolver {
  readonly name: string;
  readonly version: string;
  resolve(query: ServicesQuery): Promise<unknown>;
}

export interface SiteServicesOptions {
  resolver: ServicesResolver;
  locationPath: string;
  /**
   * Required and never defaulted to the clock, so identical inputs give
   * identical artifacts. Also pinned as every EvidenceItem/ConflictRecord
   * `recordedAt`, so a re-run of the same lookup re-appends cleanly instead
   * of colliding with the earlier transaction (same rule as PB-026).
   */
  retrievedOn: IsoDate;
}

// ─── Artifact and outcome ────────────────────────────────────────────────────

export const FIELD_OUTCOME_STATUSES = [
  'supported',
  'not-found',
  'unavailable',
  'requires-document',
  'unknown',
] as const;
export type FieldOutcomeStatus = (typeof FIELD_OUTCOME_STATUSES)[number];

const FieldOutcome = z.strictObject({
  fieldId: z.string().min(1),
  group: z.enum(['service', 'capacity', 'site-condition', 'environmental']),
  outcome: z.enum(FIELD_OUTCOME_STATUSES),
  reason: z.string().min(1),
  /** The evidence proposed for a supported field; empty otherwise. */
  evidenceIds: z.array(z.string()),
  requestedDocuments: z.array(z.string()),
});
export type FieldOutcome = z.infer<typeof FieldOutcome>;

const ScopeEntry = z.strictObject({ fieldId: z.string().min(1), reason: z.string().min(1) });
const ServicesConflict = z.strictObject({
  fieldId: z.string().min(1),
  values: z.array(z.string()),
  description: z.string().min(1),
});

const ProposedServiceValue = z.strictObject({
  fieldId: z.string().min(1),
  value: z.string().min(1),
  evidenceId: z.string().min(1),
});

const SiteServicesResultZ = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('found'),
    sources: z.array(ServicesSourceSpec),
    /**
     * The resolver's raw answers, including ones this stage declined (a
     * capacity-from-map, a point-only match, an invalid value). Keep for
     * provenance; never quote them.
     */
    findings: z.array(ServicesFinding),
    /** The answers this stage accepted — the only values a consumer may quote. */
    proposedServicesValues: z.array(ProposedServiceValue),
    fields: z.array(FieldOutcome),
    conflicts: z.array(ServicesConflict),
    outOfScope: z.array(ScopeEntry),
  }),
  z.strictObject({
    kind: z.literal('ambiguous'),
    candidates: z.array(z.strictObject({ id: z.string(), description: z.string() })),
    fields: z.array(FieldOutcome),
  }),
  z.strictObject({
    kind: z.literal('not-found'),
    searchNote: z.string().min(1),
    fields: z.array(FieldOutcome),
  }),
  z.strictObject({
    kind: z.literal('unavailable'),
    reason: z.string().min(1),
    fields: z.array(FieldOutcome),
  }),
]);
export type SiteServicesResult = z.infer<typeof SiteServicesResultZ>;

const SiteServicesArtifactZ = z.strictObject({
  formatVersion: z.literal('site-services-1'),
  taskId: RequestId,
  requestSha256: z.string().regex(/^[a-f0-9]{64}$/),
  retrievedOn: IsoDate,
  resolverName: z.string().min(1),
  resolverVersion: z.string().min(1),
  result: SiteServicesResultZ,
});

export type SiteServicesProposals = {
  taskId: string;
  sources: SourceRecord[];
  facts: ProposedFact[];
  evidence: EvidenceItem[];
  conflicts: ConflictRecord[];
  exportSources: z.infer<typeof SourceExportMetadata>[];
};

export type SiteServicesOutcome = {
  relativePath: string;
  path: string;
  repeated: boolean;
  result: SiteServicesResult;
  proposals: SiteServicesProposals;
};

function sameValue(kind: ValueKind, a: string, b: string): boolean {
  if (kind === 'number') {
    const x = Number(a);
    const y = Number(b);
    const scale = Math.max(Math.abs(x), Math.abs(y));
    return scale === 0 ? x === y : Math.abs(x - y) / scale <= NUMBER_TOLERANCE;
  }
  if (kind === 'text') return a.trim().toLowerCase() === b.trim().toLowerCase();
  // Store evidence is never value-kind validated, so a JSON-kind comparison
  // can meet a non-JSON value; compare by exact string instead of crashing
  // the stage (identical malformed strings agree, everything else differs).
  try {
    return canonicalJson(JSON.parse(a) as unknown) === canonicalJson(JSON.parse(b) as unknown);
  } catch {
    return a === b;
  }
}

// ─── Stage ───────────────────────────────────────────────────────────────────

/**
 * Look up physical conditions and services for a task's parcel. Always
 * publishes an artifact with an explicit outcome for every requested PB-027
 * field. Returns proposals for the caller to pass to appendEvidence.
 */
export async function lookupSiteServices(
  workspacePath: string,
  taskId: string,
  options: SiteServicesOptions,
): Promise<SiteServicesOutcome> {
  const retrievedOn = IsoDate.parse(options?.retrievedOn);
  const { root, request } = readTaskContext(workspacePath, taskId);
  const requestSha256 = artifactHash(canonicalJson(request));
  const recordedAt = retrievedOn;
  const publishResult = (result: SiteServicesResult, proposals?: SiteServicesProposals) =>
    publish(root, taskId, requestSha256, options, retrievedOn, result, proposals);

  const requested = new Set(request.requestedFieldIds);
  const fieldIds = request.requestedFieldIds.filter((id) => id in SERVICES_FIELDS);
  /** Every requested field gets the same outcome, for whole-lookup results. */
  const allFields = (outcome: FieldOutcomeStatus, reason: string): FieldOutcome[] =>
    fieldIds.map((fieldId) => {
      const group = SERVICES_FIELDS[fieldId]!;
      return {
        fieldId,
        group,
        outcome,
        reason,
        evidenceIds: [],
        requestedDocuments: outcome === 'requires-document' ? DOCUMENTS_FOR[group] : [],
      };
    });

  if (fieldIds.length === 0) {
    return publishResult({
      kind: 'unavailable',
      reason: 'the task requests no physical-conditions or services fields',
      fields: [],
    });
  }
  const location = readSubjectLocation(workspacePath, taskId, options.locationPath).result;
  if (
    location.apn === null &&
    location.coordinates === null &&
    location.normalizedAddressLine === null
  ) {
    const reason =
      'PB-024 produced no APN, coordinates, or normalized address; cannot query services';
    return publishResult({ kind: 'unavailable', reason, fields: allFields('unavailable', reason) });
  }
  const county = location.aspects.find((a) => a.aspect === 'county');
  const query: ServicesQuery = {
    apn: location.apn,
    address: location.normalizedAddressLine,
    county: county?.outcome === 'resolved' ? county.value : location.county,
    state: location.state,
    coordinates: location.coordinates,
    fieldIds,
  };

  let raw: unknown;
  try {
    raw = await options.resolver.resolve(query);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return publishResult({ kind: 'unavailable', reason, fields: allFields('unavailable', reason) });
  }
  const parsed = ServicesResolverOutput.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const reason = `resolver output failed validation: ${issue ? `${issue.path.join('.')}: ${issue.message}` : 'unknown'}`;
    return publishResult({ kind: 'unavailable', reason, fields: allFields('unavailable', reason) });
  }
  const output = parsed.data;
  if (output.kind === 'unavailable') {
    return publishResult({ ...output, fields: allFields('unavailable', output.reason) });
  }
  if (output.kind === 'not-found') {
    return publishResult({ ...output, fields: allFields('not-found', output.searchNote) });
  }
  if (output.kind === 'ambiguous') {
    return publishResult({
      ...output,
      fields: allFields(
        'unknown',
        `${output.candidates.length} parcels match; the parcel must be narrowed first`,
      ),
    });
  }

  // ── found ──
  const sources = output.sources.map((spec, index) =>
    SourceRecord.parse({
      sourceId: evidenceRecordId('source', taskId, {
        resolver: options.resolver.name,
        index,
        citation: spec.citation,
        kind: spec.kind,
        retrievedOn,
      }),
      citation: spec.citation,
      publisher: spec.publisher,
      authority:
        spec.kind === 'dataset' || spec.kind === 'service-area-map'
          ? 'agency-database'
          : 'primary-document',
      retrievedOn,
      ...(spec.asOf !== undefined ? { asOf: spec.asOf } : {}),
      ...(spec.url !== undefined ? { url: spec.url } : {}),
    }),
  );
  const outOfScope = new Map<string, string>();
  const facts: ProposedFact[] = [];
  const evidence: EvidenceItem[] = [];
  const usedSources = new Set<number>();
  /** Per field: the evidence it gained, and the non-supported answers it got. */
  const supportedBy = new Map<string, string[]>();
  /**
   * One answer per (field, source, value): a resolver that repeats itself is
   * one answer. Deduplicating before evidence creation keeps the store free
   * of factId collisions from differing passage prose and the field's reason
   * honest about how many sources supported it.
   */
  const seenSupported = new Set<string>();
  const otherAnswers = new Map<
    string,
    { outcome: FieldOutcomeStatus; reason: string; documents: string[] }[]
  >();
  const note = (
    fieldId: string,
    outcome: FieldOutcomeStatus,
    reason: string,
    documents: string[] = [],
  ) => {
    otherAnswers.set(fieldId, [
      ...(otherAnswers.get(fieldId) ?? []),
      { outcome, reason, documents },
    ]);
  };

  for (const finding of output.findings) {
    const { fieldId } = finding;
    if (!requested.has(fieldId)) {
      outOfScope.set(fieldId, 'not requested by this task');
      continue;
    }
    const group = SERVICES_FIELDS[fieldId];
    if (group === undefined) {
      outOfScope.set(
        fieldId,
        GIS_FIELDS.has(fieldId)
          ? 'belongs to PB-026 GIS'
          : 'not a physical-conditions or services field',
      );
      continue;
    }
    if (finding.outcome !== 'supported') {
      note(
        fieldId,
        finding.outcome,
        finding.note ?? `the resolver reported ${finding.outcome}`,
        finding.outcome === 'requires-document'
          ? (finding.requestedDocuments ?? DOCUMENTS_FOR[group])
          : [],
      );
      continue;
    }
    const dedupeKey = `${fieldId}|${finding.sourceIndex}|${finding.value}`;
    if (seenSupported.has(dedupeKey)) continue;
    seenSupported.add(dedupeKey);
    const spec = output.sources[finding.sourceIndex!]!;
    // Rule 1: a source that cannot confirm this group never fills it.
    if (!SUPPORTING_SOURCE_KINDS[group].includes(spec.kind)) {
      note(
        fieldId,
        'requires-document',
        group === 'capacity'
          ? `a ${spec.kind} shows availability only; capacity needs a will-serve letter or capacity study`
          : `a ${spec.kind} cannot confirm a ${group} field`,
        DOCUMENTS_FOR[group],
      );
      continue;
    }
    const problem = parcelMatchProblem(finding.parcelMatch ?? null, location.apn);
    if (problem !== undefined) {
      note(fieldId, 'unknown', `unconfirmed parcel: ${problem}`);
      continue;
    }
    const kind = getField(fieldId)!.valueKind;
    const invalid = invalidValueReason(kind, finding.value!);
    if (invalid !== undefined) {
      note(fieldId, 'unknown', `the value "${finding.value}" is ${invalid}`);
      continue;
    }
    const source = sources[finding.sourceIndex!]!;
    const numeric = kind === 'number' ? Number(finding.value) : undefined;
    const fact = ProposedFact.parse({
      factId: evidenceRecordId('fact', taskId, {
        fieldId,
        sourceId: source.sourceId,
        value: finding.value,
      }),
      value: finding.value,
      ...(numeric !== undefined && finding.unit !== undefined
        ? { normalizedValue: { numeric, unit: finding.unit } }
        : {}),
      supportingPassage:
        finding.supportingPassage ?? `${fieldId} from ${spec.publisher} (${spec.kind})`,
      ...(finding.supportingLocator !== undefined
        ? { supportingLocator: finding.supportingLocator }
        : {}),
      sourceId: source.sourceId,
      claimType: spec.kind === 'site-survey' ? 'site-observation' : 'document-extract',
      derivation: 'source-extracted-value',
    });
    const item = EvidenceItem.parse({
      evidenceId: evidenceRecordId('evidence', taskId, { fieldId, factId: fact.factId }),
      subjectId: fieldId,
      fact,
      confidence: 'medium',
      confidenceRationale: `${spec.kind} from ${spec.publisher}, matched to the parcel by ${finding.parcelMatch!.basis}. Proposals are unverified.`,
      recordedAt,
    });
    facts.push(fact);
    evidence.push(item);
    supportedBy.set(fieldId, [...(supportedBy.get(fieldId) ?? []), item.evidenceId]);
    usedSources.add(finding.sourceIndex!);
  }

  // Conflicts among supported values, including evidence already in the store.
  const store = readEvidenceStore(root, taskId);
  const conflicts: ConflictRecord[] = [];
  const artifactConflicts: z.infer<typeof ServicesConflict>[] = [];
  for (const fieldId of supportedBy.keys()) {
    const kind = getField(fieldId)!.valueKind;
    const items = [
      ...store.evidence.filter((e) => e.subjectId === fieldId),
      ...evidence.filter((e) => e.subjectId === fieldId),
    ]
      .filter(
        (item, index, all) => all.findIndex((o) => o.evidenceId === item.evidenceId) === index,
      )
      // Walk in evidence-ID order so the value kept for a within-tolerance
      // group does not depend on what is already stored; otherwise a re-run
      // renders the same conflictId with different text and the store rejects it.
      .sort((a, b) => (a.evidenceId < b.evidenceId ? -1 : a.evidenceId > b.evidenceId ? 1 : 0));
    const distinct: string[] = [];
    for (const item of items) {
      if (!distinct.some((v) => sameValue(kind, v, item.fact.value)))
        distinct.push(item.fact.value);
    }
    if (distinct.length < 2) continue;
    // A fixed display order too, so the text never depends on arrival order.
    distinct.sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
    const evidenceIds = items.map((item) => item.evidenceId).sort();
    // Accurate wording (items sharing a value within tolerance are not extra
    // dissenting sources) and truncated values, so the description can never
    // overflow ConflictRecord.description's cap and crash the stage.
    const renderValue = (value: string): string =>
      value.length > 160 ? `${value.slice(0, 157)}…` : value;
    const shown = distinct.slice(0, 4).map(renderValue);
    const suffix = distinct.length > 4 ? ` (and ${distinct.length - 4} more distinct values)` : '';
    const description =
      `${items.length} evidence items carry ${distinct.length} distinct values ` +
      `for ${fieldId}: ${shown.join(' vs ')}${suffix}`;
    conflicts.push(
      ConflictRecord.parse({
        conflictId: evidenceRecordId('conflict', taskId, { fieldId, evidenceIds }),
        subjectId: fieldId,
        evidenceIds,
        description,
        recordedAt,
      }),
    );
    artifactConflicts.push({ fieldId, values: distinct, description });
  }

  // Rule 2: one explicit outcome per requested field.
  const fields: FieldOutcome[] = fieldIds.map((fieldId) => {
    const group = SERVICES_FIELDS[fieldId]!;
    const supported = supportedBy.get(fieldId);
    const others = otherAnswers.get(fieldId) ?? [];
    if (supported !== undefined) {
      return {
        fieldId,
        group,
        outcome: 'supported',
        reason:
          `supported by ${supported.length} source${supported.length === 1 ? '' : 's'}` +
          (others.length > 0
            ? `; other answers: ${others.map((o) => `${o.outcome} (${o.reason})`).join('; ')}`
            : ''),
        evidenceIds: supported,
        requestedDocuments: [],
      };
    }
    // Most specific unsupported answer wins: requires-document, then unavailable, not-found, unknown.
    const rank: Record<FieldOutcomeStatus, number> = {
      'requires-document': 0,
      unavailable: 1,
      'not-found': 2,
      unknown: 3,
      supported: 4,
    };
    const best = [...others].sort((a, b) => rank[a.outcome] - rank[b.outcome])[0];
    const fallback = defaultOutcome(group);
    const chosen = best ?? {
      ...fallback,
      documents: fallback.outcome === 'requires-document' ? DOCUMENTS_FOR[group] : [],
    };
    return {
      fieldId,
      group,
      outcome: chosen.outcome,
      reason: chosen.reason,
      evidenceIds: [],
      requestedDocuments: chosen.outcome === 'requires-document' ? chosen.documents : [],
    };
  });

  const usedIndexes = [...usedSources].sort((a, b) => a - b);
  const proposals: SiteServicesProposals = {
    taskId,
    sources: usedIndexes.map((index) => sources[index]!),
    facts,
    evidence,
    conflicts,
    exportSources: usedIndexes.map((index) => {
      const spec = output.sources[index]!;
      return SourceExportMetadata.parse({
        sourceId: sources[index]!.sourceId,
        output: {
          id: sources[index]!.sourceId,
          sourceType: spec.outputSource.sourceType,
          publisher: spec.publisher,
          title: spec.outputSource.title,
          locator: spec.outputSource.locator,
          primary: spec.outputSource.primary,
        },
        authorityLevel: spec.authorityLevel,
      });
    }),
  };
  return publishResult(
    {
      kind: 'found',
      sources: output.sources,
      findings: output.findings,
      proposedServicesValues: evidence.map((item) => ({
        fieldId: item.subjectId,
        value: item.fact.value,
        evidenceId: item.evidenceId,
      })),
      fields,
      conflicts: artifactConflicts,
      outOfScope: [...outOfScope].map(([fieldId, reason]) => ({ fieldId, reason })),
    },
    proposals,
  );
}

function publish(
  root: string,
  taskId: string,
  requestSha256: string,
  options: SiteServicesOptions,
  retrievedOn: string,
  result: SiteServicesResult,
  proposals?: SiteServicesProposals,
): SiteServicesOutcome {
  const bytes = canonicalJson({
    formatVersion: 'site-services-1',
    taskId,
    requestSha256,
    retrievedOn,
    resolverName: options.resolver.name,
    resolverVersion: options.resolver.version,
    result,
  });
  const relativePath = `research/site-services/services-${artifactHash(bytes)}.json`;
  const { path, repeated } = publishArtifactOnce(root, relativePath, bytes);
  return {
    relativePath,
    path,
    repeated,
    result,
    proposals: proposals ?? {
      taskId,
      sources: [],
      facts: [],
      evidence: [],
      conflicts: [],
      exportSources: [],
    },
  };
}

/** Read and verify a published site-services artifact. */
export function readSiteServices(
  workspacePath: string,
  taskId: string,
  relativePath: string,
): { taskId: string; result: SiteServicesResult } {
  const { root, request } = readTaskContext(workspacePath, taskId);
  const snapshot = readHashBoundArtifact(
    root,
    relativePath,
    /^research\/site-services\/services-([a-f0-9]{64})\.json$/,
    SiteServicesArtifactZ,
  );
  if (
    snapshot.taskId !== taskId ||
    snapshot.requestSha256 !== artifactHash(canonicalJson(request))
  ) {
    throw new Error('site-services artifact request mismatch');
  }
  return { taskId: snapshot.taskId, result: snapshot.result };
}
