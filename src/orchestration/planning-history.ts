/**
 * PB-030: Planning case and comparables search.
 *
 * Reads a PB-024 subject-location artifact, queries a planning-history
 * resolver, and proposes `history.*` list items into the PB-021 evidence store.
 * Comparable projects are kept in the artifact for the Planning History and
 * Comparables Agent (PB-036); they never become field evidence.
 *
 * Key design decisions:
 *
 *   - One fact per case record.  A history field is a list, and two sources
 *     usually list different cases that complement each other, so each record
 *     becomes its own list-item fact with its own source.
 *   - Conflicts are per case.  Records sharing a case reference conflict only
 *     when both state a disposition, decision date, or retained-unit count and
 *     those differ.  A source that is silent on the outcome does not conflict.
 *   - Outcomes are labelled, never inferred.  `confirmed` needs a stated final
 *     disposition with its own supporting passage; `pending` and `not-stated`
 *     are written into the list item.  `history.approvals_denials` takes only
 *     confirmed approvals or denials; anything else stays unresolved.
 *   - City and county sources must match the PB-024 permitting jurisdiction or
 *     county.  State, federal, and other sources (state environmental
 *     clearinghouses, courts) are accepted without a name check; the top-level
 *     APN/address echo is what ties the records to the subject parcel.
 *   - Searches that returned no records are kept with their sources so a later
 *     `not-found` finding can cite where the engine looked.  An empty search is
 *     never treated as proof that no history exists.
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
import type { AuthorityLevel } from '../schemas/field-catalog.js';
import {
  artifactHash,
  canonicalJson,
  publishArtifactOnce,
  readHashBoundArtifact,
  readTaskContext,
} from './task-artifacts.js';
import { evidenceRecordId, SourceExportMetadata } from '../evidence/store.js';
import {
  normalizeAddressLine,
  readSubjectLocation,
  type AspectResolution,
} from './subject-location.js';

// ─── Stage constants ──────────────────────────────────────────────────────────

/** Fields this stage proposes: the whole `history` catalog domain. */
export const HISTORY_FIELDS = new Set([
  'history.prior_projects',
  'history.entitlement_cases',
  'history.approvals_denials',
  'history.permits',
  'history.code_enforcement',
  'history.environmental_filings',
  'history.preapplication',
  'history.public_hearings',
  'history.litigation',
  'history.recorded_maps',
]);

export const APPROVALS_DENIALS_FIELD = 'history.approvals_denials';

/** Dispositions that count as an approval or denial. */
export const DECISION_DISPOSITIONS = new Set(['approved', 'conditionally-approved', 'denied']);

/** Upper bound on a comparables request. */
export const MAX_COMPARABLES = 50;

const MAX_FACT_VALUE = 4096;

// ─── Adapter types ────────────────────────────────────────────────────────────

/** Source metadata the resolver supplies.  asOf and publishedOn are never invented. */
export const HistorySourceSpec = z.strictObject({
  citation: z.string().trim().min(1).max(2048),
  publisher: z.string().trim().min(1).max(256),
  authority: AuthorityClassification,
  /** The jurisdiction that keeps this record. */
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
export type HistorySourceSpec = z.infer<typeof HistorySourceSpec>;

export const Disposition = z.enum([
  'approved',
  'conditionally-approved',
  'denied',
  'withdrawn',
  'expired',
  'completed',
  'pending',
  'other',
]);
export type Disposition = z.infer<typeof Disposition>;

/** An outcome the source states explicitly, with its own supporting passage. */
export const CaseOutcome = z.strictObject({
  disposition: Disposition,
  /** The outcome as the source words it, e.g. "Approved with conditions". */
  statedAs: z.string().trim().min(1).max(256),
  decidedOn: IsoDate.optional(),
  decisionBody: z.string().trim().min(1).max(256).optional(),
  /** Vote tally as stated, e.g. "4-1". */
  vote: z.string().trim().min(1).max(64).optional(),
  supportingPassage: z.string().trim().min(1).max(3000),
  supportingLocator: z.string().trim().max(250).optional(),
});
export type CaseOutcome = z.infer<typeof CaseOutcome>;

export const TimelineEvent = z.strictObject({
  event: z.enum([
    'filed',
    'deemed-complete',
    'hearing',
    'decision',
    'appeal',
    'issued',
    'finaled',
    'expired',
    'recorded',
    'other',
  ]),
  date: IsoDate,
  note: z.string().trim().min(1).max(256).optional(),
});
export type TimelineEvent = z.infer<typeof TimelineEvent>;

const caseRecordShape = {
  /** The keeping agency's case, permit, document, or docket number. */
  caseRef: z.string().trim().min(1).max(128),
  description: z.string().trim().min(1).max(1000),
  sourceIndex: z.number().int().min(0),
  supportingPassage: z.string().trim().min(1).max(4000),
  supportingLocator: z.string().trim().max(250).optional(),
  outcome: CaseOutcome.optional(),
  conditions: z.array(z.string().trim().min(1).max(1000)).max(200).default([]),
  timeline: z.array(TimelineEvent).max(50).default([]),
  /** Existing units the project keeps, only when the source states a count. */
  retainedUnits: z
    .strictObject({
      count: z.number().int().min(0),
      supportingPassage: z.string().trim().min(1).max(1000),
    })
    .optional(),
};

/** A case on the subject parcel, proposed under one `history.*` field. */
export const SiteCaseRecord = z.strictObject({ fieldId: z.string().min(1), ...caseRecordShape });
export type SiteCaseRecord = z.infer<typeof SiteCaseRecord>;

/** A comparable project elsewhere.  Kept for PB-036; never proposed as field evidence. */
export const ComparableRecord = z.strictObject({
  ...caseRecordShape,
  jurisdiction: z.strictObject({
    name: z.string().trim().min(1).max(128),
    level: z.enum(['city', 'county', 'other']),
  }),
  /** Address or APN as the source gives it. */
  location: z.string().trim().min(1).max(512).optional(),
});
export type ComparableRecord = z.infer<typeof ComparableRecord>;

/** A source searched for one field that returned no records. */
export const EmptySearch = z.strictObject({
  fieldId: z.string().min(1),
  sourceIndex: z.number().int().min(0),
  note: z.string().trim().min(1).max(1024),
});
export type EmptySearch = z.infer<typeof EmptySearch>;

export const HistoryParcelCandidate = z.strictObject({
  id: z.string().trim().min(1),
  description: z.string().trim().min(1),
});

const FoundOutput = z
  .strictObject({
    kind: z.literal('found'),
    /** The APN the resolver queried; must equal query.apn when one was supplied. */
    echoApn: z.string().nullable(),
    /** The address the resolver queried; required when query.apn is null. */
    echoAddress: z.string().nullable(),
    sources: z.array(HistorySourceSpec).min(1),
    records: z.array(SiteCaseRecord).max(1000).default([]),
    emptySearches: z.array(EmptySearch).max(500).default([]),
    comparables: z.array(ComparableRecord).max(500).default([]),
  })
  .superRefine((output, ctx) => {
    const lists = ['records', 'emptySearches', 'comparables'] as const;
    for (const list of lists)
      output[list].forEach((entry, index) => {
        if (entry.sourceIndex >= output.sources.length)
          ctx.addIssue({
            code: 'custom',
            path: [list, index, 'sourceIndex'],
            message: `sourceIndex ${entry.sourceIndex} has no matching source`,
          });
      });
  });

/** Validated shape the resolver must return. */
export const HistoryResolverOutput = z.discriminatedUnion('kind', [
  FoundOutput,
  z.strictObject({
    kind: z.literal('ambiguous'),
    candidates: z.array(HistoryParcelCandidate).min(2),
    sources: z.array(HistorySourceSpec).default([]),
  }),
  z.strictObject({ kind: z.literal('not-found'), searchNote: z.string().trim().min(1) }),
  z.strictObject({ kind: z.literal('unavailable'), reason: z.string().trim().min(1) }),
]);
export type HistoryResolverOutput = z.infer<typeof HistoryResolverOutput>;

// ─── Adapter interface ────────────────────────────────────────────────────────

export interface PlanningHistoryResolver {
  readonly name: string;
  readonly version: string;
  resolve(query: PlanningHistoryQuery): Promise<unknown>;
}

export type PlanningHistoryQuery = {
  apn: string | null;
  address: string | null;
  jurisdiction: string;
  jurisdictionLevel: 'city' | 'county' | 'other';
  county: string | null;
  state: string | null;
  coordinates: { lat: number; lon: number } | null;
  /** Requested `history.*` fields only. */
  requestedFieldIds: readonly string[];
  /** Null when the caller did not ask for comparables. */
  comparables: { developmentIntent: string | null; maxResults: number } | null;
};

export interface PlanningHistoryOptions {
  resolver: PlanningHistoryResolver;
  /** Relative path to the saved PB-024 artifact. */
  locationPath: string;
  /** Required; never defaulted to wall clock. */
  retrievedOn: IsoDate;
  /** Injectable clock for EvidenceItem.recordedAt. */
  now?: () => Date;
  /** Ask the resolver for comparable projects as well. */
  comparables?: { maxResults: number };
}

// ─── Artifact and outcome types ───────────────────────────────────────────────

export const OutcomeLabel = z.enum(['confirmed', 'pending', 'not-stated']);
export type OutcomeLabel = z.infer<typeof OutcomeLabel>;

const LabelledSiteRecord = z.strictObject({
  record: SiteCaseRecord,
  outcomeLabel: OutcomeLabel,
  evidenceId: z.string().min(1),
});
const LabelledComparable = z.strictObject({
  record: ComparableRecord,
  outcomeLabel: OutcomeLabel,
  sourceId: z.string().min(1),
});
const HistoryConflict = z.strictObject({
  fieldId: z.string().min(1),
  caseRef: z.string().min(1),
  evidenceIds: z.array(z.string()),
  authorities: z.array(z.string()),
  description: z.string().min(1),
});
const RejectedEntry = z.strictObject({
  kind: z.enum(['record', 'empty-search', 'comparable']),
  fieldId: z.string().nullable(),
  caseRef: z.string().nullable(),
  sourceIndex: z.number().int().min(0),
  reason: z.string().min(1),
});
const UnresolvedEntry = z.strictObject({
  fieldId: z.string().min(1),
  caseRef: z.string().min(1),
  sourceIndex: z.number().int().min(0),
  reason: z.string().min(1),
});
const OutOfScopeEntry = z.strictObject({
  fieldId: z.string().min(1),
  reason: z.string().min(1),
});
const RecordedEmptySearch = z.strictObject({
  fieldId: z.string().min(1),
  sourceId: z.string().min(1),
  note: z.string().min(1),
});

const PlanningHistoryResultZ = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('found'),
    echoApn: z.string().nullable(),
    echoAddress: z.string().nullable(),
    sources: z.array(HistorySourceSpec),
    records: z.array(LabelledSiteRecord),
    conflicts: z.array(HistoryConflict),
    unresolved: z.array(UnresolvedEntry),
    emptySearches: z.array(RecordedEmptySearch),
    comparables: z.array(LabelledComparable),
    /** Comparables dropped because none were asked for or the cap was reached. */
    ignoredComparables: z.number().int().min(0),
    outOfScope: z.array(OutOfScopeEntry),
    rejected: z.array(RejectedEntry),
  }),
  z.strictObject({
    kind: z.literal('ambiguous'),
    candidates: z.array(HistoryParcelCandidate),
    sources: z.array(HistorySourceSpec),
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
export type PlanningHistoryResult = z.infer<typeof PlanningHistoryResultZ>;
type FoundResult = Extract<PlanningHistoryResult, { kind: 'found' }>;

const PlanningHistoryArtifactZ = z.strictObject({
  formatVersion: z.literal('planning-history-1'),
  taskId: RequestId,
  requestSha256: z.string().regex(/^[a-f0-9]{64}$/),
  retrievedOn: IsoDate,
  resolverName: z.string().min(1),
  resolverVersion: z.string().min(1),
  query: z.json(),
  result: PlanningHistoryResultZ,
});

/** PB-021-ready proposals.  Empty for non-found outcomes. */
export type PlanningHistoryProposals = {
  taskId: string;
  sources: SourceRecord[];
  facts: ProposedFact[];
  evidence: EvidenceItem[];
  conflicts: ConflictRecord[];
  exportSources: z.infer<typeof SourceExportMetadata>[];
};

/** Return value of lookupPlanningHistory.  An artifact is always published. */
export type PlanningHistoryOutcome = {
  relativePath: string;
  path: string;
  repeated: boolean;
  result: PlanningHistoryResult;
  proposals: PlanningHistoryProposals;
};

// ─── Internal helpers ─────────────────────────────────────────────────────────

function emptyProposals(taskId: string): PlanningHistoryProposals {
  return { taskId, sources: [], facts: [], evidence: [], conflicts: [], exportSources: [] };
}

// Same rules as PB-028's private helpers, so both stages compare names alike.
function normalizeApn(apn: string): string {
  return apn.replace(/[-\s]/g, '').toUpperCase();
}

function normalizeJurisdictionName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/^(city|town|county)\s+of\s+/i, '');
}

// Agencies write the same number as "VAR 2017-002" and "VAR-2017-002".
function normalizeCaseRef(ref: string): string {
  return ref.replace(/[^a-z0-9]/gi, '').toUpperCase();
}

/**
 * Derive AuthorityLevel from the keeping jurisdiction's level, with `other`
 * as regional — the final internal rule recorded in
 * docs/adr/0001-output-contract.md. The level stays on internal
 * SourceExportMetadata; publicly, the catalog's authority levels attach to
 * authoritySearches entries, never to sources or findings.
 */
function authorityLevelFor(level: HistorySourceSpec['jurisdiction']['level']): AuthorityLevel {
  if (level === 'city') return 'municipal';
  if (level === 'county') return 'county';
  if (level === 'state') return 'state';
  if (level === 'federal') return 'federal';
  return 'regional';
}

export function outcomeLabel(outcome: CaseOutcome | undefined): OutcomeLabel {
  if (outcome === undefined) return 'not-stated';
  return outcome.disposition === 'pending' ? 'pending' : 'confirmed';
}

/** City/county sources must keep records for the subject's permitting jurisdiction or county. */
function checkSiteSource(
  spec: HistorySourceSpec,
  permitting: AspectResolution,
  county: AspectResolution | undefined,
): string | null {
  const level = spec.jurisdiction.level;
  if (level !== 'city' && level !== 'county') return null;
  const name = normalizeJurisdictionName(spec.jurisdiction.name);
  const accepted = [permitting, county]
    .filter((a): a is AspectResolution => a?.outcome === 'resolved' && a.value !== null)
    .map((a) => normalizeJurisdictionName(a.value!));
  if (accepted.includes(name)) return null;
  return (
    `source jurisdiction "${spec.jurisdiction.name}" (${level}) matches neither permitting ` +
    `jurisdiction "${permitting.value ?? '(unresolved)'}" nor county "${county?.value ?? '(unresolved)'}"`
  );
}

function checkComparableSource(spec: HistorySourceSpec, record: ComparableRecord): string | null {
  const level = spec.jurisdiction.level;
  if (level !== 'city' && level !== 'county') return null;
  if (
    normalizeJurisdictionName(spec.jurisdiction.name) ===
    normalizeJurisdictionName(record.jurisdiction.name)
  )
    return null;
  return (
    `source jurisdiction "${spec.jurisdiction.name}" does not keep records for ` +
    `comparable jurisdiction "${record.jurisdiction.name}"`
  );
}

function describeOutcome(outcome: CaseOutcome | undefined): string {
  if (outcome === undefined) return 'Outcome: not stated by the source';
  const details = [
    outcome.decidedOn !== undefined ? `on ${outcome.decidedOn}` : null,
    outcome.decisionBody !== undefined ? `by ${outcome.decisionBody}` : null,
    outcome.vote !== undefined ? `vote ${outcome.vote}` : null,
  ].filter((part): part is string => part !== null);
  const suffix = details.length ? `, ${details.join(', ')}` : '';
  if (outcome.disposition === 'pending')
    return `Outcome: pending, not yet decided (${outcome.statedAs}${suffix})`;
  return `Outcome: ${outcome.statedAs} (${outcome.disposition}${suffix})`;
}

/**
 * Deterministic list-item text for one case.  Conditions, then the timeline,
 * collapse to counts when the full text would exceed the fact length limit;
 * the artifact keeps them in full.
 */
export function summarizeCase(record: SiteCaseRecord | ComparableRecord): string {
  const head = [`${record.caseRef}: ${record.description}`, describeOutcome(record.outcome)];
  const units =
    record.retainedUnits !== undefined ? [`Retained units: ${record.retainedUnits.count}`] : [];
  const fullConditions = record.conditions.length
    ? [`Conditions (${record.conditions.length}): ${record.conditions.join('; ')}`]
    : [];
  const countedConditions = record.conditions.length
    ? [`Conditions: ${record.conditions.length} recorded`]
    : [];
  const fullTimeline = record.timeline.length
    ? [`Timeline: ${record.timeline.map((e) => `${e.event} ${e.date}`).join('; ')}`]
    : [];
  const countedTimeline = record.timeline.length
    ? [`Timeline: ${record.timeline.length} events recorded`]
    : [];
  const attempts = [
    [...head, ...units, ...fullConditions, ...fullTimeline],
    [...head, ...units, ...countedConditions, ...fullTimeline],
    [...head, ...units, ...countedConditions, ...countedTimeline],
  ];
  for (const parts of attempts) {
    const text = parts.join(' | ');
    if (text.length <= MAX_FACT_VALUE) return text;
  }
  // Unreachable with the schema's field bounds; kept as a hard guarantee.
  return attempts[2]!.join(' | ').slice(0, MAX_FACT_VALUE);
}

function joinPassages(record: SiteCaseRecord): { passage: string; locator?: string } {
  const passages = [record.supportingPassage];
  if (record.outcome && record.outcome.supportingPassage !== record.supportingPassage)
    passages.push(record.outcome.supportingPassage);
  if (record.retainedUnits && !passages.includes(record.retainedUnits.supportingPassage))
    passages.push(record.retainedUnits.supportingPassage);
  const locators = [record.supportingLocator, record.outcome?.supportingLocator].filter(
    (l): l is string => l !== undefined && l !== '',
  );
  const locator = [...new Set(locators)].join('; ');
  return { passage: passages.join('\n\n'), ...(locator ? { locator } : {}) };
}

function buildSourceRecord(
  spec: HistorySourceSpec,
  sourceIndex: number,
  taskId: string,
  resolverName: string,
  retrievedOn: string,
): SourceRecord {
  return SourceRecord.parse({
    sourceId: evidenceRecordId('source', taskId, {
      stage: 'planning-history',
      resolverName,
      sourceIndex,
      citation: spec.citation,
      retrievedOn,
    }),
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
  spec: HistorySourceSpec,
  source: SourceRecord,
): z.infer<typeof SourceExportMetadata> {
  return SourceExportMetadata.parse({
    sourceId: source.sourceId,
    output: {
      id: source.sourceId,
      sourceType: spec.outputSource.sourceType,
      publisher: spec.publisher,
      title: spec.outputSource.title,
      locator: spec.outputSource.locator,
      primary: spec.outputSource.primary,
    },
    authorityLevel: authorityLevelFor(spec.jurisdiction.level),
  });
}

function buildEvidence(
  record: SiteCaseRecord,
  source: SourceRecord,
  taskId: string,
  recordedAt: string,
): EvidenceItem {
  const value = summarizeCase(record);
  const { passage, locator } = joinPassages(record);
  const fact = ProposedFact.parse({
    factId: evidenceRecordId('fact', taskId, {
      fieldId: record.fieldId,
      sourceId: source.sourceId,
      value,
    }),
    value,
    supportingPassage: passage,
    ...(locator !== undefined ? { supportingLocator: locator } : {}),
    sourceId: source.sourceId,
    claimType: 'document-extract',
    derivation: 'source-extracted-value',
  });
  const label = outcomeLabel(record.outcome);
  return EvidenceItem.parse({
    evidenceId: evidenceRecordId('evidence', taskId, {
      fieldId: record.fieldId,
      factId: fact.factId,
    }),
    subjectId: record.fieldId,
    fact,
    confidence: 'medium',
    confidenceRationale:
      `Planning record from ${source.publisher}; outcome ${label}. ` +
      'Proposals are unverified assertions.',
    recordedAt,
  });
}

/** The claims two records about the same case can disagree on. */
function comparableClaims(record: SiteCaseRecord): Record<string, string | undefined> {
  return {
    disposition: record.outcome?.disposition,
    decidedOn: record.outcome?.decidedOn,
    retainedUnits:
      record.retainedUnits !== undefined ? String(record.retainedUnits.count) : undefined,
  };
}

function caseDisagrees(records: SiteCaseRecord[]): boolean {
  const claims = records.map(comparableClaims);
  for (const key of ['disposition', 'decidedOn', 'retainedUnits']) {
    const stated = new Set(claims.map((c) => c[key]).filter((v) => v !== undefined));
    if (stated.size > 1) return true;
  }
  return false;
}

// ─── Main stage ───────────────────────────────────────────────────────────────

/**
 * Search planning history for the subject parcel (and, when asked, comparable
 * projects) and return PB-021-ready proposals.  Always publishes an artifact.
 * Does not call appendEvidence; the caller stores proposals explicitly.
 */
export async function lookupPlanningHistory(
  workspacePath: string,
  taskId: string,
  options: PlanningHistoryOptions,
): Promise<PlanningHistoryOutcome> {
  if (!options || typeof options.retrievedOn !== 'string' || options.retrievedOn.trim() === '') {
    throw new Error('lookupPlanningHistory requires options with a non-empty retrievedOn date.');
  }
  const maxComparables = options.comparables?.maxResults;
  if (
    maxComparables !== undefined &&
    (!Number.isInteger(maxComparables) || maxComparables < 1 || maxComparables > MAX_COMPARABLES)
  ) {
    throw new Error(`comparables.maxResults must be an integer from 1 to ${MAX_COMPARABLES}.`);
  }

  const { root, request } = readTaskContext(workspacePath, taskId);
  const requestSha256 = artifactHash(canonicalJson(request));
  const recordedAt = options.now ? options.now().toISOString() : options.retrievedOn;
  const requestedFieldIds = new Set(request.requestedFieldIds);
  const requestedHistory = request.requestedFieldIds.filter((id) => HISTORY_FIELDS.has(id));
  if (requestedHistory.length === 0 && maxComparables === undefined) {
    throw new Error(
      'lookupPlanningHistory needs a requested history field or a comparables request.',
    );
  }

  const location = readSubjectLocation(workspacePath, taskId, options.locationPath);
  const permitting = location.result.aspects.find((a) => a.aspect === 'permittingJurisdiction');
  const county = location.result.aspects.find((a) => a.aspect === 'county');

  const query: PlanningHistoryQuery = {
    apn: location.result.apn,
    address: location.result.normalizedAddressLine,
    jurisdiction: permitting?.value ?? '',
    jurisdictionLevel: permitting?.level ?? 'other',
    county: county?.outcome === 'resolved' ? county.value : null,
    state: location.result.state,
    coordinates: location.result.coordinates,
    requestedFieldIds: requestedHistory,
    comparables:
      maxComparables !== undefined
        ? {
            developmentIntent: request.projectContext.developmentIntent ?? null,
            maxResults: maxComparables,
          }
        : null,
  };
  const publish = (result: PlanningHistoryResult, proposals?: PlanningHistoryProposals) =>
    publishHistory(root, taskId, requestSha256, options, query, result, proposals);

  if (!permitting || permitting.outcome !== 'resolved' || permitting.value === null) {
    return publish({
      kind: 'unavailable',
      reason:
        `permitting jurisdiction not resolved by PB-024 ` +
        `(outcome: ${permitting?.outcome ?? 'missing'}); cannot build planning-history query`,
    });
  }
  if (query.apn === null && query.address === null) {
    return publish({
      kind: 'unavailable',
      reason: 'PB-024 supplied neither an APN nor an address; cannot identify the parcel',
    });
  }

  let raw: unknown;
  try {
    raw = await options.resolver.resolve(query);
  } catch (error) {
    return publish({
      kind: 'unavailable',
      reason: error instanceof Error ? error.message : String(error),
    });
  }

  const parsed = HistoryResolverOutput.safeParse(raw);
  if (!parsed.success) {
    return publish({
      kind: 'unavailable',
      reason: `resolver output failed validation: ${parsed.error.issues[0]?.message ?? 'unknown'}`,
    });
  }
  const output = parsed.data;
  if (output.kind === 'not-found') return publish(output);
  if (output.kind === 'unavailable') return publish(output);
  if (output.kind === 'ambiguous') return publish(output);

  const echoFailure = checkEcho(query, output.echoApn, output.echoAddress);
  if (echoFailure) return publish(echoFailure);

  const processed = processFound(taskId, output, options, permitting, county, {
    requestedFieldIds,
    recordedAt,
    maxComparables: maxComparables ?? 0,
  });
  return publish(processed.result, processed.proposals);
}

function checkEcho(
  query: PlanningHistoryQuery,
  echoApn: string | null,
  echoAddress: string | null,
): Extract<PlanningHistoryResult, { kind: 'wrong-jurisdiction' }> | null {
  if (query.apn !== null) {
    if (echoApn !== null && normalizeApn(echoApn) === normalizeApn(query.apn)) return null;
    return {
      kind: 'wrong-jurisdiction',
      expected: query.apn,
      received: echoApn ?? '(null)',
      reason: `resolver echoed APN "${echoApn ?? '(null)'}", which does not match query APN "${query.apn}"`,
    };
  }
  const expected = query.address!;
  const queried = normalizeAddressLine(expected).normalizedLine;
  const echoed = echoAddress !== null ? normalizeAddressLine(echoAddress).normalizedLine : null;
  if (queried !== null && echoed !== null && queried === echoed) return null;
  return {
    kind: 'wrong-jurisdiction',
    expected,
    received: echoAddress ?? '(null)',
    reason:
      echoAddress === null
        ? 'resolver did not echo an address; cannot verify parcel identity'
        : `resolver echoed address "${echoAddress}", which does not match query address "${expected}"`,
  };
}

// ─── Found-result processor ───────────────────────────────────────────────────

function processFound(
  taskId: string,
  output: Extract<HistoryResolverOutput, { kind: 'found' }>,
  options: PlanningHistoryOptions,
  permitting: AspectResolution,
  county: AspectResolution | undefined,
  context: { requestedFieldIds: ReadonlySet<string>; recordedAt: string; maxComparables: number },
): { result: FoundResult; proposals: PlanningHistoryProposals } {
  const sources = output.sources.map((spec, i) =>
    buildSourceRecord(spec, i, taskId, options.resolver.name, options.retrievedOn),
  );
  const exportSources = output.sources.map((spec, i) => buildExportSource(spec, sources[i]!));

  const outOfScope = new Map<string, string>();
  const rejected: FoundResult['rejected'] = [];
  const unresolved: FoundResult['unresolved'] = [];
  const scopeReason = (fieldId: string): string | null => {
    if (!HISTORY_FIELDS.has(fieldId)) return 'not a PB-030 field';
    if (!context.requestedFieldIds.has(fieldId)) return 'not requested';
    return null;
  };

  // Site records.
  const accepted: { record: SiteCaseRecord; evidence: EvidenceItem }[] = [];
  for (const record of output.records) {
    const reason = scopeReason(record.fieldId);
    if (reason) {
      outOfScope.set(record.fieldId, reason);
      continue;
    }
    const spec = output.sources[record.sourceIndex]!;
    const mismatch = checkSiteSource(spec, permitting, county);
    if (mismatch) {
      rejected.push({
        kind: 'record',
        fieldId: record.fieldId,
        caseRef: record.caseRef,
        sourceIndex: record.sourceIndex,
        reason: mismatch,
      });
      continue;
    }
    if (
      record.fieldId === APPROVALS_DENIALS_FIELD &&
      !DECISION_DISPOSITIONS.has(record.outcome?.disposition ?? '')
    ) {
      unresolved.push({
        fieldId: record.fieldId,
        caseRef: record.caseRef,
        sourceIndex: record.sourceIndex,
        reason:
          record.outcome === undefined
            ? 'source states no outcome; an approval or denial cannot be confirmed'
            : `source states "${record.outcome.statedAs}", which is not an approval or denial`,
      });
      continue;
    }
    accepted.push({
      record,
      evidence: buildEvidence(record, sources[record.sourceIndex]!, taskId, context.recordedAt),
    });
  }

  const evidence = [...new Map(accepted.map((a) => [a.evidence.evidenceId, a.evidence])).values()];

  // Per-case conflicts within each field.
  const groups = new Map<string, { record: SiteCaseRecord; evidence: EvidenceItem }[]>();
  for (const entry of accepted) {
    const key = `${entry.record.fieldId}\u0000${normalizeCaseRef(entry.record.caseRef)}`;
    groups.set(key, [...(groups.get(key) ?? []), entry]);
  }
  const conflicts: ConflictRecord[] = [];
  const artifactConflicts: FoundResult['conflicts'] = [];
  for (const group of groups.values()) {
    const ids = [...new Set(group.map((g) => g.evidence.evidenceId))].sort();
    if (ids.length < 2 || !caseDisagrees(group.map((g) => g.record))) continue;
    const { fieldId, caseRef } = group[0]!.record;
    const authorities = group.map((g) => output.sources[g.record.sourceIndex]!.authority);
    const sides = group.map(
      (g, i) =>
        `${authorities[i]}: "${g.record.outcome?.statedAs ?? 'outcome not stated'}"` +
        (g.record.outcome?.decidedOn ? ` on ${g.record.outcome.decidedOn}` : '') +
        (g.record.retainedUnits ? `, ${g.record.retainedUnits.count} retained units` : ''),
    );
    const description = `${group.length} sources disagree on case ${caseRef} for ${fieldId}: ${sides.join(' vs ')}`;
    conflicts.push(
      ConflictRecord.parse({
        conflictId: evidenceRecordId('conflict', taskId, { fieldId, caseRef, evidenceIds: ids }),
        subjectId: fieldId,
        evidenceIds: ids,
        description,
        recordedAt: context.recordedAt,
      }),
    );
    artifactConflicts.push({ fieldId, caseRef, evidenceIds: ids, authorities, description });
  }

  // Empty searches.
  const emptySearches: FoundResult['emptySearches'] = [];
  for (const search of output.emptySearches) {
    const reason = scopeReason(search.fieldId);
    if (reason) {
      outOfScope.set(search.fieldId, reason);
      continue;
    }
    const mismatch = checkSiteSource(output.sources[search.sourceIndex]!, permitting, county);
    if (mismatch) {
      rejected.push({
        kind: 'empty-search',
        fieldId: search.fieldId,
        caseRef: null,
        sourceIndex: search.sourceIndex,
        reason: mismatch,
      });
      continue;
    }
    emptySearches.push({
      fieldId: search.fieldId,
      sourceId: sources[search.sourceIndex]!.sourceId,
      note: search.note,
    });
  }

  // Comparables: PROVISIONAL(Q9): the catalog has no comparables field, so
  // comparables stay in the artifact for PB-036 instead of becoming evidence.
  const comparables: FoundResult['comparables'] = [];
  let ignoredComparables = 0;
  for (const record of output.comparables) {
    if (comparables.length >= context.maxComparables) {
      ignoredComparables += 1;
      continue;
    }
    const mismatch = checkComparableSource(output.sources[record.sourceIndex]!, record);
    if (mismatch) {
      rejected.push({
        kind: 'comparable',
        fieldId: null,
        caseRef: record.caseRef,
        sourceIndex: record.sourceIndex,
        reason: mismatch,
      });
      continue;
    }
    comparables.push({
      record,
      outcomeLabel: outcomeLabel(record.outcome),
      sourceId: sources[record.sourceIndex]!.sourceId,
    });
  }

  return {
    result: {
      kind: 'found',
      echoApn: output.echoApn,
      echoAddress: output.echoAddress,
      sources: output.sources,
      records: accepted.map(({ record, evidence: item }) => ({
        record,
        outcomeLabel: outcomeLabel(record.outcome),
        evidenceId: item.evidenceId,
      })),
      conflicts: artifactConflicts,
      unresolved,
      emptySearches,
      comparables,
      ignoredComparables,
      outOfScope: [...outOfScope].map(([fieldId, reason]) => ({ fieldId, reason })),
      rejected,
    },
    proposals: {
      taskId,
      sources,
      facts: evidence.map((item) => item.fact),
      evidence,
      conflicts,
      exportSources,
    },
  };
}

// ─── Publish helper ───────────────────────────────────────────────────────────

function publishHistory(
  root: string,
  taskId: string,
  requestSha256: string,
  options: PlanningHistoryOptions,
  query: PlanningHistoryQuery,
  result: PlanningHistoryResult,
  proposals?: PlanningHistoryProposals,
): PlanningHistoryOutcome {
  const bytes = canonicalJson({
    formatVersion: 'planning-history-1',
    taskId,
    requestSha256,
    retrievedOn: options.retrievedOn,
    resolverName: options.resolver.name,
    resolverVersion: options.resolver.version,
    query,
    result,
  });
  const relativePath = `research/planning-history/history-${artifactHash(bytes)}.json`;
  const { path, repeated } = publishArtifactOnce(root, relativePath, bytes);
  return { relativePath, path, repeated, result, proposals: proposals ?? emptyProposals(taskId) };
}

// ─── Verified artifact reader ─────────────────────────────────────────────────

/** Read and verify a published planning-history artifact. */
export function readPlanningHistory(
  workspacePath: string,
  taskId: string,
  relativePath: string,
): {
  taskId: string;
  result: PlanningHistoryResult;
  /** The retrieval date recorded in the artifact (part of every source identity). */
  retrievedOn: string;
  /** The resolver that produced the artifact (part of every source identity). */
  resolverName: string;
} {
  const { root, request } = readTaskContext(workspacePath, taskId);
  const snapshot = readHashBoundArtifact(
    root,
    relativePath,
    /^research\/planning-history\/history-([a-f0-9]{64})\.json$/,
    PlanningHistoryArtifactZ,
  );
  if (
    snapshot.taskId !== taskId ||
    snapshot.requestSha256 !== artifactHash(canonicalJson(request))
  ) {
    throw new Error('planning-history artifact request mismatch');
  }
  return {
    taskId: snapshot.taskId,
    result: snapshot.result,
    retrievedOn: snapshot.retrievedOn,
    resolverName: snapshot.resolverName,
  };
}
