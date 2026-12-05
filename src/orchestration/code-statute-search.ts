/**
 * PB-029: Municipal code and statute search.
 *
 * Reads a PB-024 subject-location artifact, asks a legal-authority resolver for
 * the local ordinances and state statutes that bear on the requested
 * `land_use.*` and `standards.*` fields, and returns PB-021-ready proposals:
 * each current provision is quoted verbatim, with its exact locator, as
 * evidence for the fields it bears on.  Interpreting a provision into a field
 * value is left to the Land Use (PB-032) and Development Standards (PB-033)
 * agents.
 *
 * Key design decisions:
 *
 *   - Only current provisions become evidence.  Superseded and
 *     not-yet-effective provisions stay in the artifact with their status and
 *     amendment history, so they are visible but cannot be exported as law.
 *   - Status must agree with the stated dates: a superseded provision names
 *     its replacement or a repeal/amendment, a not-yet-effective one has a
 *     future effective date, and a current one has no future effective date.
 *   - Treatment follows the source's authority classification, never the
 *     publisher: statute, regulation, and municipal code are binding;
 *     secondary sources and commercial databases are summaries; everything
 *     else is guidance.
 *   - Effective dates come only from the provision itself, never from
 *     retrieval or publication dates.
 *   - No conflict records.  Quoted provisions are not field values, so they
 *     cannot disagree as values; two sources quoting the same section
 *     differently are flagged as a text disagreement for review.
 *   - City and county sources must match the permitting jurisdiction, the
 *     county, or a related jurisdiction the caller named; state sources must
 *     match the subject's state.
 */

import { z } from 'zod';
import { IsoDate } from '../schemas/project-input.js';
import {
  AuthorityClassification,
  EvidenceItem,
  ProposedFact,
  SourceRecord,
} from '../schemas/evidence.js';
import { RequestId } from '../schemas/research-request.js';
import { jurisdictionKey, sameJurisdiction } from '../schemas/place-identity.js';
import { getField, type AuthorityLevel } from '../schemas/field-catalog.js';
import {
  artifactHash,
  canonicalJson,
  publishArtifactOnce,
  readHashBoundArtifact,
  readTaskContext,
} from './task-artifacts.js';
import { evidenceRecordId, SourceExportMetadata } from '../evidence/store.js';
import { readSubjectLocation, toStateCode, type AspectResolution } from './subject-location.js';

// ─── Stage constants ──────────────────────────────────────────────────────────

/** Catalog domains whose fields are governed by codes and statutes. */
export const LAW_DOMAINS = new Set(['land_use', 'standards']);

const BINDING_AUTHORITIES = new Set<AuthorityClassification>([
  'statute',
  'regulation',
  'municipal-code',
]);
const SUMMARY_AUTHORITIES = new Set<AuthorityClassification>([
  'secondary-source',
  'commercial-database',
]);

export const MAX_TOPICS = 20;

// ─── Adapter types ────────────────────────────────────────────────────────────

export const LawSourceSpec = z.strictObject({
  citation: z.string().trim().min(1).max(2048),
  publisher: z.string().trim().min(1).max(256),
  authority: AuthorityClassification,
  /** The jurisdiction whose law or guidance this is. */
  jurisdiction: z.strictObject({
    name: z.string().trim().min(1).max(128),
    level: z.enum(['city', 'county', 'state', 'federal', 'other']),
  }),
  /** Code edition or "current through" date, when the source states one. */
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
export type LawSourceSpec = z.infer<typeof LawSourceSpec>;

export const HistoryEntry = z.strictObject({
  action: z.enum(['enacted', 'amended', 'repealed', 'renumbered']),
  /** The enacting measure as stated, e.g. "Ord. 2023-15" or "Stats. 2021, ch. 162". */
  reference: z.string().trim().min(1).max(256).optional(),
  adoptedOn: IsoDate.optional(),
  effectiveOn: IsoDate.optional(),
});
export type HistoryEntry = z.infer<typeof HistoryEntry>;

export const ProvisionStatus = z.enum(['current', 'superseded', 'not-yet-effective']);
export type ProvisionStatus = z.infer<typeof ProvisionStatus>;

export const LawProvision = z.strictObject({
  sourceIndex: z.number().int().min(0),
  /** Exact pin cite: section, subsection, or table, e.g. "Sec. 808.2.020.B". */
  locator: z.string().trim().min(1).max(250),
  heading: z.string().trim().min(1).max(256).optional(),
  /** The provision's text, verbatim. */
  text: z.string().trim().min(1).max(4000),
  /** Fields the resolver says the provision bears on. */
  fieldIds: z.array(z.string().min(1)).max(20).default([]),
  status: ProvisionStatus,
  effectiveOn: IsoDate.optional(),
  history: z.array(HistoryEntry).max(50).default([]),
  /** Locator of the replacing provision, when the source names one. */
  supersededBy: z.string().trim().min(1).max(250).optional(),
});
export type LawProvision = z.infer<typeof LawProvision>;

export const LawSearch = z.strictObject({
  sourceIndex: z.number().int().min(0),
  terms: z.string().trim().min(1).max(512),
  resultCount: z.number().int().min(0),
});
export type LawSearch = z.infer<typeof LawSearch>;

/** Validated shape the resolver must return. */
export const LawResolverOutput = z.discriminatedUnion('kind', [
  z
    .strictObject({
      kind: z.literal('found'),
      sources: z.array(LawSourceSpec).min(1),
      provisions: z.array(LawProvision).max(500).default([]),
      searches: z.array(LawSearch).max(500).default([]),
    })
    .superRefine((output, ctx) => {
      for (const list of ['provisions', 'searches'] as const)
        output[list].forEach((entry, index) => {
          if (entry.sourceIndex >= output.sources.length)
            ctx.addIssue({
              code: 'custom',
              path: [list, index, 'sourceIndex'],
              message: `sourceIndex ${entry.sourceIndex} has no matching source`,
            });
        });
    }),
  z.strictObject({ kind: z.literal('not-found'), searchNote: z.string().trim().min(1) }),
  z.strictObject({ kind: z.literal('unavailable'), reason: z.string().trim().min(1) }),
]);
export type LawResolverOutput = z.infer<typeof LawResolverOutput>;

// ─── Adapter interface ────────────────────────────────────────────────────────

export const RelatedJurisdiction = z.strictObject({
  name: z.string().trim().min(1).max(128),
  level: z.enum(['city', 'county', 'other']),
  /** Why its law matters, e.g. "sphere-of-influence city for annexation". */
  reason: z.string().trim().min(1).max(256),
});
export type RelatedJurisdiction = z.infer<typeof RelatedJurisdiction>;

export interface CodeStatuteResolver {
  readonly name: string;
  readonly version: string;
  resolve(query: CodeStatuteQuery): Promise<unknown>;
}

export type CodeStatuteQuery = {
  jurisdiction: string;
  jurisdictionLevel: 'city' | 'county' | 'other';
  county: string | null;
  /** USPS code, e.g. "CA". */
  state: string | null;
  relatedJurisdictions: readonly RelatedJurisdiction[];
  /** Zoning districts the caller already knows (e.g. from PB-028). */
  zoningDistricts: readonly string[];
  /** Requested `land_use.*` and `standards.*` fields only. */
  requestedFieldIds: readonly string[];
  /** Extra subjects the caller wants searched, e.g. "by-right lot splits". */
  topics: readonly string[];
  developmentIntent: string | null;
};

const CallerInputs = z.strictObject({
  relatedJurisdictions: z.array(RelatedJurisdiction).max(10).default([]),
  zoningDistricts: z.array(z.string().trim().min(1).max(64)).max(10).default([]),
  topics: z.array(z.string().trim().min(1).max(256)).max(MAX_TOPICS).default([]),
});

export interface CodeStatuteOptions {
  resolver: CodeStatuteResolver;
  /** Relative path to the saved PB-024 artifact. */
  locationPath: string;
  /** Required; never defaulted to wall clock.  Also the date statuses are checked against. */
  retrievedOn: IsoDate;
  /** Injectable clock for EvidenceItem.recordedAt. */
  now?: () => Date;
  relatedJurisdictions?: RelatedJurisdiction[];
  zoningDistricts?: string[];
  topics?: string[];
}

// ─── Artifact and outcome types ───────────────────────────────────────────────

export const Treatment = z.enum(['binding', 'guidance', 'summary']);
export type Treatment = z.infer<typeof Treatment>;

const RecordedProvision = z.strictObject({
  provision: LawProvision,
  sourceId: z.string().min(1),
  treatment: Treatment,
  /** Requested in-scope fields this provision was proposed under (current only). */
  proposedFor: z.array(z.string()),
  /** Evidence IDs, in the order of proposedFor. */
  evidenceIds: z.array(z.string()),
});
const RejectedProvision = z.strictObject({
  sourceIndex: z.number().int().min(0),
  locator: z.string().min(1),
  reason: z.string().min(1),
});
const OutOfScopeEntry = z.strictObject({
  fieldId: z.string().min(1),
  locator: z.string().min(1),
  reason: z.string().min(1),
});
const RecordedSearch = z.strictObject({
  sourceId: z.string().min(1),
  terms: z.string().min(1),
  resultCount: z.number().int().min(0),
});
const TextDisagreement = z.strictObject({
  locator: z.string().min(1),
  sourceIds: z.array(z.string()),
  description: z.string().min(1),
});

/** Per-evidence treatment and effective date for the PB-032 handoff. */
export const ProvisionAssessment = z.strictObject({
  evidenceId: z.string().min(1),
  treatment: Treatment,
  effectiveOn: IsoDate.optional(),
});
export type ProvisionAssessment = z.infer<typeof ProvisionAssessment>;

const CodeStatuteResultZ = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('found'),
    sources: z.array(LawSourceSpec),
    provisions: z.array(RecordedProvision),
    assessments: z.array(ProvisionAssessment),
    searches: z.array(RecordedSearch),
    textDisagreements: z.array(TextDisagreement),
    outOfScope: z.array(OutOfScopeEntry),
    rejected: z.array(RejectedProvision),
  }),
  z.strictObject({ kind: z.literal('not-found'), searchNote: z.string().min(1) }),
  z.strictObject({ kind: z.literal('unavailable'), reason: z.string().min(1) }),
]);
export type CodeStatuteResult = z.infer<typeof CodeStatuteResultZ>;
type FoundResult = Extract<CodeStatuteResult, { kind: 'found' }>;

const CodeStatuteArtifactZ = z.strictObject({
  formatVersion: z.literal('code-statute-search-1'),
  taskId: RequestId,
  requestSha256: z.string().regex(/^[a-f0-9]{64}$/),
  retrievedOn: IsoDate,
  resolverName: z.string().min(1),
  resolverVersion: z.string().min(1),
  query: z.json(),
  result: CodeStatuteResultZ,
});

/** PB-021-ready proposals.  Empty for non-found outcomes; never any conflicts. */
export type CodeStatuteProposals = {
  taskId: string;
  sources: SourceRecord[];
  facts: ProposedFact[];
  evidence: EvidenceItem[];
  exportSources: z.infer<typeof SourceExportMetadata>[];
};

export type CodeStatuteOutcome = {
  relativePath: string;
  path: string;
  repeated: boolean;
  result: CodeStatuteResult;
  proposals: CodeStatuteProposals;
};

// ─── Internal helpers ─────────────────────────────────────────────────────────

function emptyProposals(taskId: string): CodeStatuteProposals {
  return { taskId, sources: [], facts: [], evidence: [], exportSources: [] };
}

// "Sec. 17.20.040.A" and "Section 17.20.040(A)" are the same pin cite.
function normalizeLocator(locator: string): string {
  return locator
    .toLowerCase()
    .replace(/^\s*(section|sec\.?|§+)\s*/, '')
    .replace(/[^a-z0-9]/g, '');
}

export function treatmentFor(authority: AuthorityClassification): Treatment {
  if (BINDING_AUTHORITIES.has(authority)) return 'binding';
  if (SUMMARY_AUTHORITIES.has(authority)) return 'summary';
  return 'guidance';
}

/**
 * Derive AuthorityLevel from the issuing jurisdiction's level, with `other`
 * as regional — the final internal rule recorded in
 * docs/adr/0001-output-contract.md. The level stays on internal
 * SourceExportMetadata; publicly, the catalog's authority levels attach to
 * authoritySearches entries, never to sources or findings.
 */
function authorityLevelFor(level: LawSourceSpec['jurisdiction']['level']): AuthorityLevel {
  if (level === 'city') return 'municipal';
  if (level === 'county') return 'county';
  if (level === 'state') return 'state';
  if (level === 'federal') return 'federal';
  return 'regional';
}

/** ISO dates compare correctly as strings once cut to the day. */
const day = (date: string) => date.slice(0, 10);

/** Why a provision's stated status disagrees with its stated dates, or null. */
export function statusProblem(provision: LawProvision, onDate: string): string | null {
  const today = day(onDate);
  const effective = provision.effectiveOn !== undefined ? day(provision.effectiveOn) : null;
  if (provision.status === 'current' && effective !== null && effective > today)
    return `marked current, but its effective date ${provision.effectiveOn} is after ${today}`;
  if (provision.status === 'not-yet-effective' && (effective === null || effective <= today))
    return `marked not yet effective without an effective date after ${today}`;
  if (
    provision.status === 'superseded' &&
    provision.supersededBy === undefined &&
    !provision.history.some((h) => h.action === 'repealed' || h.action === 'amended')
  )
    return 'marked superseded without a replacing provision or a repeal or amendment';
  return null;
}

function checkSource(
  spec: LawSourceSpec,
  query: CodeStatuteQuery,
  permitting: AspectResolution,
  county: AspectResolution | undefined,
): string | null {
  const { name, level } = spec.jurisdiction;
  if (level === 'state') {
    if (query.state !== null && toStateCode(name) === query.state) return null;
    return `state source "${name}" does not match the subject's state "${query.state ?? '(unknown)'}"`;
  }
  if (level !== 'city' && level !== 'county') return null;
  // The same shared rule as PB-028, levels included: "Fresno Co." is the
  // county aspect "Fresno", but never the city of Fresno (code review fix).
  const accepted = [
    ...[permitting, county]
      .filter((a): a is AspectResolution => a?.outcome === 'resolved' && a.value !== null)
      .map((a) => ({ name: a.value!, level: a.aspect === 'county' ? 'county' : a.level })),
    ...query.relatedJurisdictions,
  ];
  if (accepted.some((ref) => sameJurisdiction(spec.jurisdiction, ref))) return null;
  return (
    `source jurisdiction "${name}" (${level}) is not the permitting jurisdiction, ` +
    `the county, or a related jurisdiction the caller named`
  );
}

function buildSourceRecord(
  spec: LawSourceSpec,
  sourceIndex: number,
  taskId: string,
  resolverName: string,
  retrievedOn: string,
): SourceRecord {
  return SourceRecord.parse({
    sourceId: evidenceRecordId('source', taskId, {
      stage: 'code-statute-search',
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
  spec: LawSourceSpec,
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

function buildFact(provision: LawProvision, source: SourceRecord, taskId: string): ProposedFact {
  return ProposedFact.parse({
    factId: evidenceRecordId('fact', taskId, {
      sourceId: source.sourceId,
      locator: provision.locator,
      text: provision.text,
    }),
    value: provision.text,
    supportingPassage: provision.text,
    supportingLocator: provision.locator,
    sourceId: source.sourceId,
    claimType: 'regulatory-standard',
    derivation: 'direct-source-quotation',
  });
}

// ─── Main stage ───────────────────────────────────────────────────────────────

/**
 * Search the codes and statutes that govern the subject and return
 * PB-021-ready proposals.  Always publishes an artifact.  Does not call
 * appendEvidence; the caller stores proposals explicitly.
 */
export async function searchCodesAndStatutes(
  workspacePath: string,
  taskId: string,
  options: CodeStatuteOptions,
): Promise<CodeStatuteOutcome> {
  if (!options || typeof options.retrievedOn !== 'string' || options.retrievedOn.trim() === '') {
    throw new Error('searchCodesAndStatutes requires options with a non-empty retrievedOn date.');
  }
  const inputs = CallerInputs.parse({
    relatedJurisdictions: options.relatedJurisdictions,
    zoningDistricts: options.zoningDistricts,
    topics: options.topics,
  });

  const { root, request } = readTaskContext(workspacePath, taskId);
  const requestSha256 = artifactHash(canonicalJson(request));
  const recordedAt = options.now ? options.now().toISOString() : options.retrievedOn;
  const requested = request.requestedFieldIds.filter((id) =>
    LAW_DOMAINS.has(getField(id)?.domain ?? ''),
  );
  if (requested.length === 0 && inputs.topics.length === 0) {
    throw new Error(
      'searchCodesAndStatutes needs a requested land_use or standards field, or a topic.',
    );
  }

  const location = readSubjectLocation(workspacePath, taskId, options.locationPath);
  const permitting = location.result.aspects.find((a) => a.aspect === 'permittingJurisdiction');
  const county = location.result.aspects.find((a) => a.aspect === 'county');
  const query: CodeStatuteQuery = {
    jurisdiction: permitting?.value ?? '',
    jurisdictionLevel: permitting?.level ?? 'other',
    county: county?.outcome === 'resolved' ? county.value : null,
    state: location.result.state !== null ? toStateCode(location.result.state) : null,
    relatedJurisdictions: inputs.relatedJurisdictions,
    zoningDistricts: inputs.zoningDistricts,
    requestedFieldIds: requested,
    topics: inputs.topics,
    developmentIntent: request.projectContext.developmentIntent ?? null,
  };
  const publish = (result: CodeStatuteResult, proposals?: CodeStatuteProposals) =>
    publishSearch(root, taskId, requestSha256, options, query, result, proposals);

  if (!permitting || permitting.outcome !== 'resolved' || permitting.value === null) {
    return publish({
      kind: 'unavailable',
      reason:
        `permitting jurisdiction not resolved by PB-024 ` +
        `(outcome: ${permitting?.outcome ?? 'missing'}); cannot tell whose code governs`,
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
  const parsed = LawResolverOutput.safeParse(raw);
  if (!parsed.success) {
    return publish({
      kind: 'unavailable',
      reason: `resolver output failed validation: ${parsed.error.issues[0]?.message ?? 'unknown'}`,
    });
  }
  const output = parsed.data;
  if (output.kind !== 'found') return publish(output);

  const processed = processFound(taskId, output, options, query, permitting, county, recordedAt);
  return publish(processed.result, processed.proposals);
}

// ─── Found-result processor ───────────────────────────────────────────────────

function processFound(
  taskId: string,
  output: Extract<LawResolverOutput, { kind: 'found' }>,
  options: CodeStatuteOptions,
  query: CodeStatuteQuery,
  permitting: AspectResolution,
  county: AspectResolution | undefined,
  recordedAt: string,
): { result: FoundResult; proposals: CodeStatuteProposals } {
  const sources = output.sources.map((spec, i) =>
    buildSourceRecord(spec, i, taskId, options.resolver.name, options.retrievedOn),
  );
  const exportSources = output.sources.map((spec, i) => buildExportSource(spec, sources[i]!));
  const sourceProblems = output.sources.map((spec) => checkSource(spec, query, permitting, county));
  const requested = new Set(query.requestedFieldIds);

  const provisions: FoundResult['provisions'] = [];
  const assessments: FoundResult['assessments'] = [];
  const outOfScope: FoundResult['outOfScope'] = [];
  const rejected: FoundResult['rejected'] = [];
  const facts = new Map<string, ProposedFact>();
  const evidence = new Map<string, EvidenceItem>();

  for (const provision of output.provisions) {
    const mismatch = sourceProblems[provision.sourceIndex];
    const problem = mismatch ?? statusProblem(provision, options.retrievedOn);
    if (problem) {
      rejected.push({
        sourceIndex: provision.sourceIndex,
        locator: provision.locator,
        reason: problem,
      });
      continue;
    }
    const spec = output.sources[provision.sourceIndex]!;
    const source = sources[provision.sourceIndex]!;
    const treatment = treatmentFor(spec.authority);

    const proposedFor: string[] = [];
    for (const fieldId of new Set(provision.fieldIds)) {
      const field = getField(fieldId);
      const reason = !field
        ? 'not a catalog field'
        : !LAW_DOMAINS.has(field.domain)
          ? 'not a land_use or standards field'
          : !requested.has(fieldId)
            ? 'not requested'
            : null;
      if (reason) outOfScope.push({ fieldId, locator: provision.locator, reason });
      else proposedFor.push(fieldId);
    }

    const evidenceIds: string[] = [];
    if (provision.status === 'current' && proposedFor.length) {
      const fact = buildFact(provision, source, taskId);
      facts.set(fact.factId, fact);
      for (const fieldId of proposedFor) {
        const item = EvidenceItem.parse({
          evidenceId: evidenceRecordId('evidence', taskId, { fieldId, factId: fact.factId }),
          subjectId: fieldId,
          fact,
          confidence: 'medium',
          confidenceRationale:
            `${treatment} text quoted from ${spec.publisher}; applicability to ${fieldId} ` +
            'is not yet interpreted. Proposals are unverified assertions.',
          recordedAt,
        });
        evidence.set(item.evidenceId, item);
        evidenceIds.push(item.evidenceId);
        assessments.push({
          evidenceId: item.evidenceId,
          treatment,
          ...(provision.effectiveOn !== undefined ? { effectiveOn: provision.effectiveOn } : {}),
        });
      }
    }
    provisions.push({
      provision,
      sourceId: source.sourceId,
      treatment,
      proposedFor: provision.status === 'current' ? proposedFor : [],
      evidenceIds,
    });
  }

  const searches: FoundResult['searches'] = [];
  for (const search of output.searches) {
    if (sourceProblems[search.sourceIndex]) continue;
    searches.push({
      sourceId: sources[search.sourceIndex]!.sourceId,
      terms: search.terms,
      resultCount: search.resultCount,
    });
  }

  return {
    result: {
      kind: 'found',
      sources: output.sources,
      provisions,
      assessments: [...new Map(assessments.map((a) => [a.evidenceId, a])).values()],
      searches,
      textDisagreements: findTextDisagreements(provisions, output.sources),
      outOfScope,
      rejected,
    },
    proposals: {
      taskId,
      sources,
      facts: [...facts.values()],
      evidence: [...evidence.values()],
      exportSources,
    },
  };
}

/** Current provisions with the same pin cite in the same jurisdiction whose text differs. */
function findTextDisagreements(
  provisions: FoundResult['provisions'],
  specs: LawSourceSpec[],
): FoundResult['textDisagreements'] {
  const groups = new Map<string, FoundResult['provisions']>();
  for (const entry of provisions) {
    if (entry.provision.status !== 'current') continue;
    const spec = specs[entry.provision.sourceIndex]!;
    const key = `${jurisdictionKey(spec.jurisdiction.name, spec.jurisdiction.level)}\u0000${normalizeLocator(entry.provision.locator)}`;
    groups.set(key, [...(groups.get(key) ?? []), entry]);
  }
  const disagreements: FoundResult['textDisagreements'] = [];
  for (const group of groups.values()) {
    const texts = new Set(group.map((g) => g.provision.text.replace(/\s+/g, ' ')));
    if (texts.size < 2) continue;
    const locator = group[0]!.provision.locator;
    disagreements.push({
      locator,
      sourceIds: [...new Set(group.map((g) => g.sourceId))].sort(),
      description: `${group.length} sources quote ${locator} with different text; confirm against the official code`,
    });
  }
  return disagreements;
}

// ─── Publish helper ───────────────────────────────────────────────────────────

function publishSearch(
  root: string,
  taskId: string,
  requestSha256: string,
  options: CodeStatuteOptions,
  query: CodeStatuteQuery,
  result: CodeStatuteResult,
  proposals?: CodeStatuteProposals,
): CodeStatuteOutcome {
  const bytes = canonicalJson({
    formatVersion: 'code-statute-search-1',
    taskId,
    requestSha256,
    retrievedOn: options.retrievedOn,
    resolverName: options.resolver.name,
    resolverVersion: options.resolver.version,
    query,
    result,
  });
  const relativePath = `research/code-statute-search/law-${artifactHash(bytes)}.json`;
  const { path, repeated } = publishArtifactOnce(root, relativePath, bytes);
  return { relativePath, path, repeated, result, proposals: proposals ?? emptyProposals(taskId) };
}

// ─── Verified artifact reader ─────────────────────────────────────────────────

/** Read and verify a published code-and-statute search artifact. */
export function readCodeStatuteSearch(
  workspacePath: string,
  taskId: string,
  relativePath: string,
): { taskId: string; result: CodeStatuteResult } {
  const { root, request } = readTaskContext(workspacePath, taskId);
  const snapshot = readHashBoundArtifact(
    root,
    relativePath,
    /^research\/code-statute-search\/law-([a-f0-9]{64})\.json$/,
    CodeStatuteArtifactZ,
  );
  if (
    snapshot.taskId !== taskId ||
    snapshot.requestSha256 !== artifactHash(canonicalJson(request))
  ) {
    throw new Error('code-statute-search artifact request mismatch');
  }
  return { taskId: snapshot.taskId, result: snapshot.result };
}
