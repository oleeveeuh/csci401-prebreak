/**
 * PB-026: GIS and physical site lookup.
 *
 * Reads a PB-024 subject-location artifact, asks an injected GIS resolver for
 * spatial and physical layers (parcel geometry, terrain, hazards,
 * environmental context, transit), and turns the results into PB-021-ready
 * evidence proposals. Like PB-025, it always publishes an artifact and never
 * calls appendEvidence itself; the caller stores the proposals.
 *
 * Three rules shape everything here:
 *
 * 1. A layer counts only if it is tied to the right parcel. A layer matched by
 *    APN or by the parcel boundary, naming the same APN as PB-024, is
 *    confirmed. A layer matched only by a point (a geocode inside or near the
 *    parcel) is recorded as unconfirmed and proposes nothing, because a point
 *    does not prove parcel identity (PB-024 makes the same choice).
 * 2. Missing coverage is never a clear condition. A layer that does not cover
 *    the parcel, or could not be read, carries no field values (the resolver
 *    contract forbids them) and is recorded as a coverage gap. "No flood data"
 *    never becomes "not in a flood zone".
 * 3. Only requested GIS fields are proposed. Anything else the resolver
 *    returns is listed in `outOfScope` with a reason, so the batch always
 *    passes PB-021's scope check.
 *
 * No network access happens here: resolvers are injected adapters, and tests
 * and the demo use the deterministic fixture in scripts/fixture-gis.mjs.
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
  describeError,
  publishArtifactOnce,
  readHashBoundArtifact,
  readTaskContext,
} from './task-artifacts.js';
import { readSubjectLocation, type SubjectLocationResult } from './subject-location.js';

// ─── Scope ───────────────────────────────────────────────────────────────────

/**
 * The catalog fields a GIS layer can answer. Site observations (trees, poles,
 * lines, encroachments, access, road conditions, wells) need a site visit or a
 * document, not a map layer, and are not here.
 */
export const GIS_FIELDS: ReadonlySet<string> = new Set([
  // Parcel geometry
  'parcel.location',
  'parcel.boundary',
  'parcel.gross_acres',
  'parcel.lot_dimensions',
  'parcel.frontage',
  // Terrain
  'physical.topography',
  'physical.slope',
  'physical.soil_series',
  // Hazards
  'physical.flood_zone',
  'physical.fault_zone',
  'physical.liquefaction',
  'physical.landslide',
  'physical.wildfire',
  // Environmental and context layers
  'physical.wetlands',
  'physical.waters',
  'physical.habitat',
  'physical.contamination',
  'physical.noise',
  'physical.historic',
  // Transit
  'services.transit',
]);

/** Fields another stage owns, with the reason recorded when a GIS resolver returns them. */
const OTHER_STAGE_FIELDS: Readonly<Record<string, string>> = {
  'land_use.airport_influence': 'belongs to PB-028 zoning and planning',
  'land_use.planning_area': 'belongs to PB-028 zoning and planning',
  'land_use.specific_plan': 'belongs to PB-028 zoning and planning',
  'standards.max_far': 'belongs to PB-028 zoning and planning',
  'standards.max_lot_coverage': 'belongs to PB-028 zoning and planning',
  'standards.min_lot_area': 'belongs to PB-028 zoning and planning',
  'parcel.net_acres': 'requires a customer document',
};

/**
 * Two numeric values within this relative difference are treated as agreeing,
 * so rounding between a GIS polygon area and an assessor record is not a
 * conflict. A judgment call, documented in docs/site-gis.md.
 */
export const GIS_NUMBER_TOLERANCE = 0.01;

const GIS_AUTHORITY = 'agency-database' as const;

// ─── Resolver contract ───────────────────────────────────────────────────────

/** One published GIS source (a service or dataset), with its retrieval metadata. */
export const GisSourceSpec = z.strictObject({
  citation: z.string().trim().min(1).max(2048),
  publisher: z.string().trim().min(1).max(256),
  /** The service or layer queried, e.g. a feature service and layer name. */
  service: z.string().trim().min(1).max(512),
  /** Which level of government issued the data (federal flood maps, a county parcel layer). */
  authorityLevel: AuthorityLevel,
  url: z.string().url().optional(),
  /** Set only when the source states a date for its data; never invented. */
  asOf: IsoDate.optional(),
  outputSource: z.strictObject({
    sourceType: z.string().trim().min(1),
    title: z.string().trim().min(1),
    locator: z.string().trim().min(1),
    primary: z.boolean(),
  }),
});
export type GisSourceSpec = z.infer<typeof GisSourceSpec>;

/** One value a covered layer gives for one field. */
export const GisFieldValue = z.strictObject({
  /**
   * Serialized by the field's catalog value kind: text as-is; number as a
   * decimal string; range as JSON `{"min":n,"max":n}`; list as a JSON array of
   * strings; location as JSON `{"lat":n,"lon":n}`.
   */
  value: z.string().trim().min(1).max(4096),
  /** Unit for a number or range, e.g. "acre", "ft", "percent". */
  unit: z.string().trim().min(1).max(64).optional(),
  supportingPassage: z.string().trim().min(1).max(8192).optional(),
  supportingLocator: z.string().trim().max(512).optional(),
});
export type GisFieldValue = z.infer<typeof GisFieldValue>;

/** How a layer result was tied to the parcel. */
export const ParcelMatch = z.strictObject({
  basis: z.enum(['apn', 'boundary', 'point']),
  /** The APN the layer result names, when it names one. */
  apn: z.string().trim().min(1).nullable(),
});

/** One layer's answer for the parcel. */
export const GisLayerResult = z.strictObject({
  /** A short layer name, e.g. "flood-hazard". */
  layer: z.string().trim().min(1).max(128),
  /** Zero-based index into the resolver's sources. */
  sourceIndex: z.number().int().min(0),
  /** The fields this layer informs, whether or not it covers the parcel. */
  fieldIds: z.array(z.string().trim().min(1)).min(1),
  /**
   * covered: the layer has data for the parcel (which may be "no hazard").
   * not-covered: the layer has no data for this location.
   * unavailable: the layer could not be read.
   */
  coverage: z.enum(['covered', 'not-covered', 'unavailable']),
  parcelMatch: ParcelMatch.nullable(),
  /** Values by field ID. Only a covered layer may carry values. */
  values: z.record(z.string(), GisFieldValue).default({}),
  /** Why the layer is not covered or unavailable; optional detail otherwise. */
  note: z.string().trim().min(1).max(2048).optional(),
});
export type GisLayerResult = z.infer<typeof GisLayerResult>;

/** The validated shape a GIS resolver must return. */
export const GisResolverOutput = z
  .discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('found'),
      sources: z.array(GisSourceSpec).min(1),
      layers: z.array(GisLayerResult).min(1),
    }),
    z.strictObject({
      kind: z.literal('ambiguous'),
      /** Several parcels match the query; the caller must narrow it. */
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
    output.layers.forEach((layer, index) => {
      if (layer.sourceIndex >= output.sources.length) {
        ctx.addIssue({
          code: 'custom',
          path: ['layers', index, 'sourceIndex'],
          message: `layer ${layer.layer} names source ${layer.sourceIndex}, but there are ${output.sources.length}`,
        });
      }
      const valued = Object.keys(layer.values);
      // Rule 2: missing coverage can never carry a value.
      if (layer.coverage !== 'covered' && valued.length > 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['layers', index, 'values'],
          message: `layer ${layer.layer} is ${layer.coverage} and must not carry values`,
        });
      }
      for (const fieldId of valued) {
        if (!layer.fieldIds.includes(fieldId)) {
          ctx.addIssue({
            code: 'custom',
            path: ['layers', index, 'values', fieldId],
            message: `layer ${layer.layer} gives a value for ${fieldId}, which it does not list in fieldIds`,
          });
        }
      }
    });
  });
export type GisResolverOutput = z.infer<typeof GisResolverOutput>;

export type GisQuery = {
  apn: string | null;
  address: string | null;
  county: string | null;
  state: string | null;
  coordinates: { lat: number; lon: number } | null;
  /** The requested GIS fields, so a resolver can skip layers nobody asked for. */
  fieldIds: string[];
};

export interface GisResolver {
  readonly name: string;
  readonly version: string;
  resolve(query: GisQuery): Promise<unknown>;
}

export interface SiteGisOptions {
  resolver: GisResolver;
  /** Relative path to the saved PB-024 artifact. */
  locationPath: string;
  /**
   * Required and never defaulted to the clock, so identical inputs give
   * identical artifacts. Also pinned as every EvidenceItem/ConflictRecord
   * `recordedAt`, so a re-run of the same lookup re-appends cleanly instead
   * of colliding with the earlier transaction.
   */
  retrievedOn: IsoDate;
}

// ─── Artifact and outcome ────────────────────────────────────────────────────

const ScopeEntry = z.strictObject({ fieldId: z.string().min(1), reason: z.string().min(1) });

const CoverageGap = z.strictObject({
  layer: z.string().min(1),
  fieldIds: z.array(z.string().min(1)),
  coverage: z.enum(['not-covered', 'unavailable']),
  note: z.string().nullable(),
});

const UnconfirmedLayer = z.strictObject({
  layer: z.string().min(1),
  fieldIds: z.array(z.string().min(1)),
  reason: z.string().min(1),
});

const InvalidValue = z.strictObject({
  layer: z.string().min(1),
  fieldId: z.string().min(1),
  value: z.string(),
  reason: z.string().min(1),
});

const GisConflict = z.strictObject({
  fieldId: z.string().min(1),
  values: z.array(z.string()),
  description: z.string().min(1),
});

const SiteGisResultZ = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('found'),
    sources: z.array(GisSourceSpec),
    /** Every layer as returned, so the artifact keeps each layer's source and coverage. */
    layers: z.array(GisLayerResult),
    /** The requested GIS fields the stage proposed values for. */
    proposedFieldIds: z.array(z.string()),
    coverageGaps: z.array(CoverageGap),
    unconfirmed: z.array(UnconfirmedLayer),
    invalidValues: z.array(InvalidValue),
    conflicts: z.array(GisConflict),
    outOfScope: z.array(ScopeEntry),
  }),
  z.strictObject({
    kind: z.literal('ambiguous'),
    candidates: z.array(z.strictObject({ id: z.string(), description: z.string() })),
  }),
  z.strictObject({ kind: z.literal('not-found'), searchNote: z.string().min(1) }),
  z.strictObject({ kind: z.literal('unavailable'), reason: z.string().min(1) }),
]);
export type SiteGisResult = z.infer<typeof SiteGisResultZ>;

const SiteGisArtifactZ = z.strictObject({
  formatVersion: z.literal('site-gis-1'),
  taskId: RequestId,
  requestSha256: z.string().regex(/^[a-f0-9]{64}$/),
  retrievedOn: IsoDate,
  resolverName: z.string().min(1),
  resolverVersion: z.string().min(1),
  result: SiteGisResultZ,
});

/** PB-021-ready proposals; pass them to appendEvidence. Empty for non-found outcomes. */
export type SiteGisProposals = {
  taskId: string;
  sources: SourceRecord[];
  facts: ProposedFact[];
  evidence: EvidenceItem[];
  conflicts: ConflictRecord[];
  exportSources: z.infer<typeof SourceExportMetadata>[];
};

export type SiteGisOutcome = {
  relativePath: string;
  path: string;
  repeated: boolean;
  result: SiteGisResult;
  proposals: SiteGisProposals;
};

// ─── Value checks ────────────────────────────────────────────────────────────

/** Check a serialized value against its field's value kind; returns why it is invalid, if it is. */
export function invalidValueReason(kind: ValueKind, value: string): string | undefined {
  const json = (): unknown => {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      return undefined;
    }
  };
  switch (kind) {
    case 'text':
      return undefined;
    case 'number':
      return Number.isFinite(Number(value)) && value.trim() !== '' ? undefined : 'not a number';
    case 'range': {
      const r = json() as { min?: unknown; max?: unknown } | undefined;
      if (typeof r?.min !== 'number' || typeof r.max !== 'number')
        return 'not a {"min","max"} range';
      return r.min <= r.max ? undefined : 'range min exceeds max';
    }
    case 'list': {
      const l = json();
      return Array.isArray(l) &&
        l.length > 0 &&
        l.every((s) => typeof s === 'string' && s.trim() !== '')
        ? undefined
        : 'not a non-empty JSON list of strings';
    }
    case 'location': {
      const p = json() as { lat?: unknown; lon?: unknown } | undefined;
      return typeof p?.lat === 'number' &&
        typeof p.lon === 'number' &&
        Math.abs(p.lat) <= 90 &&
        Math.abs(p.lon) <= 180
        ? undefined
        : 'not a {"lat","lon"} location';
    }
    default:
      return `value kind ${kind as string} is not handled by the GIS stage`;
  }
}

/** Whether two serialized values of one kind say the same thing. */
function sameValue(kind: ValueKind, a: string, b: string): boolean {
  if (kind === 'number') {
    const x = Number(a);
    const y = Number(b);
    const scale = Math.max(Math.abs(x), Math.abs(y));
    return scale === 0 ? x === y : Math.abs(x - y) / scale <= GIS_NUMBER_TOLERANCE;
  }
  if (kind === 'text') return a.trim().toLowerCase() === b.trim().toLowerCase();
  // Evidence in the store is never value-kind validated, so a range/list/
  // location comparison can meet a value that is not valid JSON at all.
  // Fall back to exact string equality instead of crashing the stage; a
  // malformed stored value then simply disagrees with everything (or agrees
  // with its own byte-identical duplicate).
  try {
    return canonicalJson(JSON.parse(a) as unknown) === canonicalJson(JSON.parse(b) as unknown);
  } catch {
    return a === b;
  }
}

/** The same parcel number, ignoring punctuation and case ("0123-456-789" = "0123456789"). */
export function sameApn(a: string, b: string): boolean {
  const canon = (s: string) => s.replace(/[^a-z0-9]/gi, '').toLowerCase();
  return canon(a) !== '' && canon(a) === canon(b);
}

/**
 * Why a result does not prove it refers to PB-024's parcel, or undefined when
 * it does: matched by APN or boundary, naming the same APN as PB-024. A
 * point-only match never proves parcel identity, even with the right APN.
 * Shared by PB-026 and PB-027.
 */
export function parcelMatchProblem(
  match: z.infer<typeof ParcelMatch> | null,
  pb024Apn: string | null,
): string | undefined {
  if (match === null) return 'the result does not say how it matched the parcel';
  if (match.basis === 'point')
    return 'matched by a point only, which does not prove parcel identity';
  if (pb024Apn === null) return 'PB-024 has no APN to confirm the parcel against';
  if (match.apn === null || !sameApn(match.apn, pb024Apn)) {
    return `the result names APN ${match.apn ?? '(none)'}, not ${pb024Apn}`;
  }
  return undefined;
}

// ─── Stage ───────────────────────────────────────────────────────────────────

/**
 * Look up GIS and physical site layers for a task's parcel. Always publishes
 * an artifact. Returns proposals for the caller to pass to appendEvidence.
 */
export async function lookupSiteGis(
  workspacePath: string,
  taskId: string,
  options: SiteGisOptions,
): Promise<SiteGisOutcome> {
  const retrievedOn = IsoDate.parse(options?.retrievedOn);
  const { root, request } = readTaskContext(workspacePath, taskId);
  const requestSha256 = artifactHash(canonicalJson(request));
  const publishResult = (result: SiteGisResult, proposals?: SiteGisProposals) =>
    publish(root, taskId, requestSha256, options, retrievedOn, result, proposals);

  const location = readSubjectLocation(workspacePath, taskId, options.locationPath).result;
  const requested = new Set(request.requestedFieldIds);
  const fieldIds = request.requestedFieldIds.filter((id) => GIS_FIELDS.has(id));
  if (fieldIds.length === 0) {
    return publishResult({ kind: 'unavailable', reason: 'the task requests no GIS fields' });
  }
  if (
    location.apn === null &&
    location.coordinates === null &&
    location.normalizedAddressLine === null
  ) {
    return publishResult({
      kind: 'unavailable',
      reason: 'PB-024 produced no APN, coordinates, or normalized address; cannot query GIS layers',
    });
  }
  const county = location.aspects.find((a) => a.aspect === 'county');
  const query: GisQuery = {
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
    return publishResult({ kind: 'unavailable', reason: describeError(error) });
  }
  const parsed = GisResolverOutput.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return publishResult({
      kind: 'unavailable',
      reason: `resolver output failed validation: ${issue ? `${issue.path.join('.')}: ${issue.message}` : 'unknown'}`,
    });
  }
  const output = parsed.data;
  if (output.kind !== 'found') return publishResult(output);

  return publishResult(
    ...processFound(root, taskId, requested, location, output, options, retrievedOn),
  );
}

function processFound(
  root: string,
  taskId: string,
  requested: ReadonlySet<string>,
  location: SubjectLocationResult,
  output: Extract<GisResolverOutput, { kind: 'found' }>,
  options: SiteGisOptions,
  retrievedOn: string,
): [SiteGisResult, SiteGisProposals] {
  const sources = output.sources.map((spec, index) =>
    SourceRecord.parse({
      sourceId: evidenceRecordId('source', taskId, {
        resolver: options.resolver.name,
        index,
        citation: spec.citation,
        service: spec.service,
        retrievedOn,
      }),
      citation: spec.citation,
      publisher: spec.publisher,
      authority: GIS_AUTHORITY,
      retrievedOn,
      ...(spec.asOf !== undefined ? { asOf: spec.asOf } : {}),
      ...(spec.url !== undefined ? { url: spec.url } : {}),
    }),
  );
  const coverageGaps: z.infer<typeof CoverageGap>[] = [];
  const unconfirmed: z.infer<typeof UnconfirmedLayer>[] = [];
  const invalidValues: z.infer<typeof InvalidValue>[] = [];
  const outOfScope = new Map<string, string>();
  const facts: ProposedFact[] = [];
  const evidence: EvidenceItem[] = [];
  const usedSources = new Set<number>();

  for (const layer of output.layers) {
    // Rule 2: a gap is recorded, never turned into a value.
    if (layer.coverage !== 'covered') {
      coverageGaps.push({
        layer: layer.layer,
        fieldIds: layer.fieldIds.filter((id) => requested.has(id) && GIS_FIELDS.has(id)),
        coverage: layer.coverage,
        note: layer.note ?? null,
      });
      continue;
    }
    // Rule 1: only a layer tied to PB-024's parcel by APN or boundary counts.
    const match = layer.parcelMatch;
    const problem = parcelMatchProblem(match, location.apn);
    if (problem !== undefined || match === null) {
      unconfirmed.push({
        layer: layer.layer,
        fieldIds: Object.keys(layer.values),
        reason: problem ?? 'the result does not say how it matched the parcel',
      });
      continue;
    }

    const source = sources[layer.sourceIndex]!;
    // Rule 2, continued: a layer that reports coverage but gives no value for
    // a requested field it informs is itself a coverage gap, never a silent
    // absence.
    const informedButValueless = layer.fieldIds.filter(
      (id) =>
        requested.has(id) &&
        GIS_FIELDS.has(id) &&
        !Object.prototype.hasOwnProperty.call(layer.values, id),
    );
    if (informedButValueless.length > 0) {
      coverageGaps.push({
        layer: layer.layer,
        fieldIds: informedButValueless,
        coverage: 'not-covered',
        note: 'the layer reports coverage but gives no value for these fields',
      });
    }
    for (const [fieldId, value] of Object.entries(layer.values)) {
      // Rule 3: only requested GIS fields become evidence.
      if (!requested.has(fieldId)) {
        outOfScope.set(fieldId, 'not requested by this task');
        continue;
      }
      if (!GIS_FIELDS.has(fieldId)) {
        outOfScope.set(fieldId, OTHER_STAGE_FIELDS[fieldId] ?? 'not a GIS layer field');
        continue;
      }
      const kind = getField(fieldId)!.valueKind;
      const invalid = invalidValueReason(kind, value.value);
      if (invalid !== undefined) {
        invalidValues.push({ layer: layer.layer, fieldId, value: value.value, reason: invalid });
        continue;
      }
      const numeric = kind === 'number' ? Number(value.value) : undefined;
      const fact = ProposedFact.parse({
        factId: evidenceRecordId('fact', taskId, {
          fieldId,
          sourceId: source.sourceId,
          layer: layer.layer,
          value: value.value,
        }),
        value: value.value,
        ...(numeric !== undefined && value.unit !== undefined
          ? { normalizedValue: { numeric, unit: value.unit } }
          : {}),
        supportingPassage:
          value.supportingPassage ??
          `${fieldId} from the ${layer.layer} layer (${source.publisher})`,
        ...(value.supportingLocator !== undefined
          ? { supportingLocator: value.supportingLocator }
          : {}),
        sourceId: source.sourceId,
        claimType:
          kind === 'number' || kind === 'range' || kind === 'location'
            ? 'measured-quantity'
            : 'document-extract',
        derivation: 'source-extracted-value',
      });
      facts.push(fact);
      evidence.push(
        EvidenceItem.parse({
          evidenceId: evidenceRecordId('evidence', taskId, { fieldId, factId: fact.factId }),
          subjectId: fieldId,
          fact,
          confidence: 'medium',
          confidenceRationale: `GIS ${layer.layer} layer, matched to the parcel by ${match.basis}. Proposals are unverified.`,
          recordedAt: retrievedOn,
        }),
      );
      usedSources.add(layer.sourceIndex);
    }
  }

  // Conflicts: new values that disagree with each other, or with evidence
  // already in the store for the same field (for example assessor acreage).
  const store = readEvidenceStore(root, taskId);
  const conflicts: ConflictRecord[] = [];
  const artifactConflicts: z.infer<typeof GisConflict>[] = [];
  for (const fieldId of [...new Set(evidence.map((e) => e.subjectId))]) {
    const kind = getField(fieldId)!.valueKind;
    const items = [
      ...store.evidence.filter((e) => e.subjectId === fieldId),
      ...evidence.filter((e) => e.subjectId === fieldId),
    ]
      .filter(
        (item, index, all) =>
          all.findIndex((other) => other.evidenceId === item.evidenceId) === index,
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
    // Word the description accurately: every item participates in a disputed
    // field, but only `distinct.length` distinct values actually disagree —
    // items sharing a value within tolerance are not counted as additional
    // dissenting sources. Values are truncated so long quoted values can
    // never overflow ConflictRecord.description's 4096-character cap (which
    // would otherwise throw out of the stage and publish no artifact).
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
        recordedAt: retrievedOn,
      }),
    );
    artifactConflicts.push({ fieldId, values: distinct, description });
  }

  // Rule 2, completed: every requested GIS field is accounted for by the
  // result — proposed, a recorded gap, an unconfirmed layer's fields, an
  // invalid value, or out of scope. A field no returned layer informs is
  // itself a coverage gap, never silently absent.
  const accounted = new Set<string>();
  for (const item of evidence) accounted.add(item.subjectId);
  for (const gap of coverageGaps) for (const id of gap.fieldIds) accounted.add(id);
  for (const entry of unconfirmed) for (const id of entry.fieldIds) accounted.add(id);
  for (const invalid of invalidValues) accounted.add(invalid.fieldId);
  for (const fieldId of outOfScope.keys()) accounted.add(fieldId);
  const requestedGisFields = [...requested].filter((id) => GIS_FIELDS.has(id));
  for (const fieldId of requestedGisFields) {
    if (!accounted.has(fieldId)) {
      coverageGaps.push({
        layer: '(no layer)',
        fieldIds: [fieldId],
        coverage: 'not-covered',
        note: 'no returned layer informs this field',
      });
    }
  }

  const usedIndexes = [...usedSources].sort((a, b) => a - b);
  const proposals: SiteGisProposals = {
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
  const result: SiteGisResult = {
    kind: 'found',
    sources: output.sources,
    layers: output.layers,
    proposedFieldIds: [...new Set(evidence.map((e) => e.subjectId))],
    coverageGaps,
    unconfirmed,
    invalidValues,
    conflicts: artifactConflicts,
    outOfScope: [...outOfScope].map(([fieldId, reason]) => ({ fieldId, reason })),
  };
  return [result, proposals];
}

/**
 * The values the stage actually proposed, as a published artifact records
 * them: covered layers only, parcel-confirmed, requested, and valid. The
 * artifact keeps every layer's raw values (including unconfirmed layers'),
 * so consumers that quote GIS values must go through this filter — quoting
 * a layer value the stage itself declined would launder unconfirmed data
 * into a new proposal.
 */
export function proposedGisValues(
  result: SiteGisResult,
): { layer: string; fieldId: string; value: GisFieldValue; sourceIndex: number }[] {
  if (result.kind !== 'found') return [];
  const proposed = new Set(result.proposedFieldIds);
  const values: { layer: string; fieldId: string; value: GisFieldValue; sourceIndex: number }[] =
    [];
  for (const layer of result.layers) {
    if (layer.coverage !== 'covered') continue;
    const unconfirmedFieldIds = new Set(
      result.unconfirmed.filter((entry) => entry.layer === layer.layer).flatMap((e) => e.fieldIds),
    );
    const invalidHere = new Set(
      result.invalidValues.filter((entry) => entry.layer === layer.layer).map((e) => e.fieldId),
    );
    for (const [fieldId, value] of Object.entries(layer.values)) {
      if (!proposed.has(fieldId)) continue;
      if (unconfirmedFieldIds.has(fieldId) || invalidHere.has(fieldId)) continue;
      values.push({ layer: layer.layer, fieldId, value, sourceIndex: layer.sourceIndex });
    }
  }
  return values;
}

function publish(
  root: string,
  taskId: string,
  requestSha256: string,
  options: SiteGisOptions,
  retrievedOn: string,
  result: SiteGisResult,
  proposals?: SiteGisProposals,
): SiteGisOutcome {
  const bytes = canonicalJson({
    formatVersion: 'site-gis-1',
    taskId,
    requestSha256,
    retrievedOn,
    resolverName: options.resolver.name,
    resolverVersion: options.resolver.version,
    result,
  });
  const relativePath = `research/site-gis/gis-${artifactHash(bytes)}.json`;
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

/** Read and verify a published site-GIS artifact. */
export function readSiteGis(
  workspacePath: string,
  taskId: string,
  relativePath: string,
): {
  taskId: string;
  result: SiteGisResult;
  /** The resolver identity and retrieval date the verified artifact records. */
  resolverName: string;
  resolverVersion: string;
  retrievedOn: IsoDate;
} {
  const { root, request } = readTaskContext(workspacePath, taskId);
  const snapshot = readHashBoundArtifact(
    root,
    relativePath,
    /^research\/site-gis\/gis-([a-f0-9]{64})\.json$/,
    SiteGisArtifactZ,
  );
  if (
    snapshot.taskId !== taskId ||
    snapshot.requestSha256 !== artifactHash(canonicalJson(request))
  ) {
    throw new Error('site-gis artifact request mismatch');
  }
  return {
    taskId: snapshot.taskId,
    result: snapshot.result,
    resolverName: snapshot.resolverName,
    resolverVersion: snapshot.resolverVersion,
    retrievedOn: snapshot.retrievedOn,
  };
}
