/**
 * PB-043: run one evaluation case through the engine and record the run.
 *
 * A case is a directory of stakeholder requests (`requests/*.json`) and a
 * `sources.manifest.json` of saved public records (PB-046). For each request,
 * in file order, the runner builds a stakeholder workspace, extracts the
 * supplied documents (PB-020), runs the lookup stages on the case's offline
 * resolvers (PB-024, PB-025, PB-026, PB-028, PB-029; PB-047 for Sanger),
 * stores their proposals through PB-039, runs the land-use (PB-032) and
 * standards (PB-033) synthesis steps, decides findings with the fixed rules
 * Jin's fixture driver uses, exports a PB-019 result snapshot, and writes a
 * PB-038 verification record. The run record names every path PB-044's
 * `scoreSavedRun` needs.
 *
 * Decisions:
 *
 *   - "Both systems" means our run plus a comparison-record slot. The
 *     comparison system (the stakeholder's report) is never executed here; a
 *     person supplies its RunReference file later. The slot records that it
 *     was not executed and, when given, the reference file's path and
 *     SHA-256. The file is hashed, never parsed, and never copied.
 *   - No clock reaches a workspace artifact. Every stage receives
 *     `configuration.runDate`; the run record alone carries wall-clock stamps.
 *   - A stage that throws is recorded `failed` and the task goes on without
 *     it; the run ends `failed-partial`. PB-024 is the exception (every later
 *     stage needs its location): its failure fails the task, and the run
 *     goes on to the next request.
 *   - One authorization pays for one live run: a live run is refused when an
 *     earlier live run of the case sent a request under the same
 *     authorization. An `EvaluationInterrupt` (or an aborted
 *     signal) stops the run at once and leaves the record `interrupted`.
 *   - Dry-run mode plans every synthesis assignment and launches nothing.
 *     Live mode needs a runtime and a matching authorization; the first
 *     launch writes a durable attempt marker, the end a receipt.
 *   - Synthesis adoption goes through `runLandUseSynthesis` and
 *     `runStandardsSynthesis`, which adopt with `adoptLandUseResult` (the
 *     function `ingestResearchBatch('land-use-result')` wraps); PB-039's
 *     precondition holds because every stage batch was ingested first. The
 *     steps expose no hook to route adoption through PB-039 itself.
 *   - Metrics that were not measured are `unavailable` with a reason, never 0.
 *     The adapter's `incomplete` flag marks token and cost totals as floors.
 *
 * No stage, resolver, agent, or store module is changed by this file.
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { stableStringify } from '../schemas/document-research.js';
import { extractWorkspaceDocuments, type DocumentExtraction } from '../documents/extraction.js';
import { readCapturedManifest } from '../orchestration/source-capture.js';
import { CAPTURED_MANIFEST_PATH, capturedSourcesForRecord } from '../schemas/source-capture.js';
import {
  decideAdoptedPackets,
  decideFindings,
  limitToRequested,
  readFieldReading,
  type PacketValueReader,
} from '../evidence/finding-rules.js';
import { prepareEvidenceOutput } from '../evidence/prepare-output.js';
import { readEvidenceStore } from '../evidence/store.js';
import {
  describeSupportReviewFailures,
  verifyTaskClaims,
  type PassageSupportReviewer,
  type SavedRecordReader,
} from '../evidence/verify-claims.js';
import {
  LaunchInterrupted,
  type SubagentRequest,
  type SubagentResult,
  type UsageSnapshot,
} from '../harness/types.js';
import {
  RelatedJurisdiction,
  searchCodesAndStatutes,
  type CodeStatuteOutcome,
  type CodeStatuteResolver,
} from '../orchestration/code-statute-search.js';
import { buildDocumentManifestFromRequest } from '../orchestration/document-manifest.js';
import {
  initializeFieldCoverage,
  markUnfinishedRemaining,
  saveFieldCoverage,
  transitionField,
} from '../orchestration/field-coverage.js';
import type { LandUseHandoffs } from '../orchestration/land-use-assembly.js';
import {
  runLandUseSynthesis,
  type LandUseFieldOutcome,
  type LandUseSynthesis,
} from '../orchestration/land-use-run.js';
import { ingestResearchBatch } from '../orchestration/packet-ingestion.js';
import {
  lookupParcelAssessor,
  type AssessorResolver,
  type ParcelAssessorOutcome,
} from '../orchestration/parcel-assessor.js';
import { lookupSiteGis, type GisResolver, type SiteGisOutcome } from '../orchestration/site-gis.js';
import { initializeStakeholderWorkspace } from '../orchestration/stakeholder-workspace.js';
import {
  deterministicDensityRederiver,
  ingestDeterministicDensity,
  runStandardsSynthesis,
  type StandardsFieldOutcome,
  type StandardsSynthesis,
} from '../orchestration/standards-stage.js';
import {
  normalizeSubjectLocation,
  type JurisdictionResolver,
  type SubjectLocationOutcome,
} from '../orchestration/subject-location.js';
import {
  lookupZoningPlanning,
  type ZoningPlanningOutcome,
  type ZoningPlanningResolver,
} from '../orchestration/zoning-planning.js';
import type { DiagnosticRecorder } from '../orchestration/diagnostics.js';
import { readResearchResult, saveResearchResult } from '../output/research-result.js';
import {
  AssemblageManifest,
  EVALUATION_RUN_FORMAT,
  EvaluationRunRecord,
  LiveAuthorization,
  RunEvent,
  type EvaluationRunMode,
  type FieldOutcome,
  type Metric,
  type StageRecord,
  type SynthesisRecord,
  type TaskRecord,
} from '../schemas/evaluation-run.js';
import { getField } from '../schemas/field-catalog.js';
import { IsoDate, Jurisdiction } from '../schemas/project-input.js';
import { parseResearchRequest, type ResearchRequest } from '../schemas/research-request.js';
import {
  sangerAssessorResolver,
  sangerCodeStatuteResolver,
  sangerGisResolver,
  sangerJurisdictionResolver,
  sangerSavedRecordReader,
  sangerUseTable,
  sangerZoningResolver,
} from './sanger-resolvers.js';
import { ALLOWED_USES_FIELD, ingestUseTable } from '../orchestration/allowed-uses.js';
import type { LoadedUseTable } from '../documents/use-table.js';

// ─── Errors ──────────────────────────────────────────────────────────────────

/** A case directory the runner refuses: missing manifest, changed bytes, bad request. */
export class EvaluationCaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EvaluationCaseError';
  }
}

/**
 * Stops the run where it is. A stage, resolver, or hook throws it (or the
 * caller aborts the signal) to leave the run `interrupted` instead of letting
 * the runner record a stage failure and move on.
 */
export class EvaluationInterrupt extends LaunchInterrupted {
  constructor(message: string) {
    super(message);
    this.name = 'EvaluationInterrupt';
  }
}

/** Live mode refused before anything was written. */
export class LiveModeRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LiveModeRefused';
  }
}

// ─── Case configuration and resolvers ────────────────────────────────────────

/** Per-case knobs the runner cannot read from the requests themselves. */
export const EvaluationCaseConfig = z.strictObject({
  /** The request file that is the site's anchor; the others are parcel identities. */
  anchorRequestFile: z.string().trim().min(1).default('request-site.json'),
  /** Zoning districts for PB-029 when PB-028 proposed no base zoning code. */
  fallbackZoningDistricts: z.array(z.string().trim().min(1).max(64)).max(10).default([]),
  relatedJurisdictions: z.array(RelatedJurisdiction).max(10).default([]),
  /** Jurisdictions the synthesis assignments list before source jurisdictions are added. */
  jurisdictions: z.array(Jurisdiction).max(32).default([]),
  /** Why a requested field has no producing stage or resolver in this case. */
  fieldNotes: z.record(z.string(), z.string().trim().min(1).max(1024)).default({}),
  /** The manifest id of the ordinance PDF the zoning and law resolvers quote. */
  ordinanceSourceId: z.string().trim().min(1).optional(),
});
export type EvaluationCaseConfig = z.infer<typeof EvaluationCaseConfig>;
export type EvaluationCaseConfigInput = z.input<typeof EvaluationCaseConfig>;

export interface CaseSourceStatus {
  id: string;
  file: string;
  inGit: boolean;
  status: 'verified' | 'absent';
  sha256: string;
}

export interface CaseResolverContext {
  caseDir: string;
  request: ResearchRequest;
  /** PB-020 results for the request's documents, in manifest order. */
  extractions: readonly DocumentExtraction[];
  sources: readonly CaseSourceStatus[];
  config: EvaluationCaseConfig;
  /** PB-059: set once the case's use table has been read for this request. */
  useTable?: LoadedUseTable;
}

/**
 * The resolvers a case runs its stages on. Each is built per request inside
 * the stage's own failure scope, so a resolver that cannot be built fails that
 * stage and nothing else.
 */
export interface CaseResolvers {
  name: string;
  jurisdiction(context: CaseResolverContext): JurisdictionResolver;
  assessor(context: CaseResolverContext): AssessorResolver;
  gis(context: CaseResolverContext): GisResolver;
  zoning(context: CaseResolverContext): ZoningPlanningResolver;
  law(context: CaseResolverContext): CodeStatuteResolver;
  /**
   * PB-058: re-derives lookup values from the case's saved, hash-checked
   * records during claim verification. A case without one leaves those
   * claims unverifiable.
   */
  savedRecords?(context: CaseResolverContext): SavedRecordReader;
  /**
   * PB-059: reads the land-use table standards.allowed_uses comes from, by text
   * position. A case without one leaves the field to PB-033.
   */
  useTable?(context: CaseResolverContext): Promise<LoadedUseTable>;
}

export const SANGER_CASE_ID = 'sanger-run-01';

/** What the Sanger bundle cannot answer, from docs/sanger-resolvers.md. */
export const SANGER_CASE_CONFIG: EvaluationCaseConfigInput = {
  anchorRequestFile: 'request-site.json',
  fallbackZoningDistricts: ['AE20'],
  relatedJurisdictions: [
    {
      name: 'City of Sanger',
      level: 'city',
      reason: 'sphere-of-influence city for the annexation path',
    },
  ],
  jurisdictions: [],
  fieldNotes: {
    'ownership.vesting_owner':
      'the County does not publish ownership online (Government Code section 6254.21), so no saved source answers it',
    'land_use.general_plan_designation':
      'the bundle holds the General Plan as PDFs, not a layer, and a designation read off a countywide map by eye would not be a checkable source',
    'land_use.overlay_zones':
      "the zoning layer's blank ZONE_CONDITION does not prove there are no overlays, so no saved source answers it",
    'jurisdiction.sphere_or_annexation':
      'no stage in this set proposes it; the LAFCo sphere map is a saved PDF a Tier 2 services resolver would read',
  },
  ordinanceSourceId: 'county-zoning-ordinance-article-2',
};

/** PB-047's resolvers over the bundle, with the Article 2 extraction found by its recorded hash. */
export function sangerCaseResolvers(): CaseResolvers {
  const ordinance = (context: CaseResolverContext): DocumentExtraction | undefined => {
    const id = context.config.ordinanceSourceId;
    const sha256 = context.sources.find((source) => source.id === id)?.sha256;
    return context.extractions.find(
      (result) => result.status === 'success' && result.baseline.sha256 === sha256,
    );
  };
  return {
    name: 'sanger-saved',
    jurisdiction: ({ caseDir }) => sangerJurisdictionResolver(caseDir),
    assessor: ({ caseDir }) => sangerAssessorResolver(caseDir),
    gis: ({ caseDir }) => sangerGisResolver(caseDir),
    zoning: (context) => sangerZoningResolver(context.caseDir, ordinance(context)),
    law: (context) => sangerCodeStatuteResolver(context.caseDir, ordinance(context)),
    savedRecords: ({ caseDir, useTable }) => sangerSavedRecordReader(caseDir, useTable),
    useTable: ({ caseDir }) => sangerUseTable(caseDir),
  };
}

/** The resolver set and configuration for a case the repository knows. */
export function knownCaseSetup(
  caseId: string,
): { resolvers: CaseResolvers; config: EvaluationCaseConfigInput } | undefined {
  if (caseId === SANGER_CASE_ID) {
    return { resolvers: sangerCaseResolvers(), config: SANGER_CASE_CONFIG };
  }
  return undefined;
}

// ─── Case loading ────────────────────────────────────────────────────────────

const SourcesManifest = z.looseObject({
  case: z.string().optional(),
  sources: z.array(
    z.looseObject({
      id: z.string().min(1),
      file: z.string().min(1),
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
      inGit: z.boolean(),
    }),
  ),
});

export interface LoadedCaseRequest {
  file: string;
  request: ResearchRequest;
  role: 'anchor' | 'identity';
  apn: string | null;
}

export interface LoadedCase {
  caseId: string;
  caseDir: string;
  requests: LoadedCaseRequest[];
  sources: CaseSourceStatus[];
  anchorRule: string;
}

const sha256Of = (bytes: Buffer | string): string =>
  createHash('sha256').update(bytes).digest('hex');

/**
 * Read a case directory: every request unchanged, and every manifest entry
 * checked against its SHA-256 when the file is present. Files kept out of
 * git may be absent; a committed file that is missing or changed refuses the
 * case.
 */
export function loadEvaluationCase(
  caseDirInput: string,
  configInput: EvaluationCaseConfigInput = {},
): LoadedCase {
  const config = EvaluationCaseConfig.parse(configInput);
  const caseDir = resolve(caseDirInput);
  if (!existsSync(caseDir) || !statSync(caseDir).isDirectory()) {
    throw new EvaluationCaseError(`case directory ${caseDir} does not exist`);
  }
  const caseId = basename(caseDir);
  const manifestPath = join(caseDir, 'sources.manifest.json');
  if (!existsSync(manifestPath)) {
    throw new EvaluationCaseError(`case ${caseId} has no sources.manifest.json`);
  }
  let manifest: z.infer<typeof SourcesManifest>;
  try {
    manifest = SourcesManifest.parse(JSON.parse(readFileSync(manifestPath, 'utf8')));
  } catch (error) {
    throw new EvaluationCaseError(`sources.manifest.json is unreadable: ${describe(error)}`);
  }
  if (manifest.case !== undefined && manifest.case !== caseId) {
    throw new EvaluationCaseError(
      `sources.manifest.json names case ${manifest.case}, but the directory is ${caseId}`,
    );
  }
  const sources: CaseSourceStatus[] = [];
  for (const entry of manifest.sources) {
    if (isAbsolute(entry.file) || entry.file.split(/[\\/]/).includes('..')) {
      throw new EvaluationCaseError(`manifest entry ${entry.id} has an unsafe path`);
    }
    const path = join(caseDir, entry.file);
    if (!existsSync(path)) {
      if (entry.inGit) {
        throw new EvaluationCaseError(
          `committed source ${entry.file} (${entry.id}) is missing from this checkout`,
        );
      }
      sources.push({ ...pick(entry), status: 'absent' });
      continue;
    }
    if (sha256Of(readFileSync(path)) !== entry.sha256) {
      throw new EvaluationCaseError(
        `source ${entry.file} (${entry.id}) no longer matches its recorded SHA-256`,
      );
    }
    sources.push({ ...pick(entry), status: 'verified' });
  }

  const requestsDir = join(caseDir, 'requests');
  if (!existsSync(requestsDir)) throw new EvaluationCaseError(`case ${caseId} has no requests/`);
  const files = readdirSync(requestsDir)
    .filter((name) => name.endsWith('.json'))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (files.length === 0) throw new EvaluationCaseError(`case ${caseId} has no request files`);
  const anchorFile = files.includes(config.anchorRequestFile)
    ? config.anchorRequestFile
    : files[0]!;
  const anchorRule = files.includes(config.anchorRequestFile)
    ? `the configured anchor request file (${config.anchorRequestFile})`
    : `the first request file in name order (${anchorFile}); the configured anchor ${config.anchorRequestFile} is not in this case`;
  const requests: LoadedCaseRequest[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    let request: ResearchRequest;
    try {
      request = parseResearchRequest(JSON.parse(readFileSync(join(requestsDir, file), 'utf8')));
    } catch (error) {
      throw new EvaluationCaseError(`requests/${file} is not a valid request: ${describe(error)}`);
    }
    if (seen.has(request.taskId)) {
      throw new EvaluationCaseError(`task ${request.taskId} appears in two request files`);
    }
    seen.add(request.taskId);
    requests.push({
      file,
      request,
      role: file === anchorFile ? 'anchor' : 'identity',
      apn: request.subject.apn ?? null,
    });
  }
  return { caseId, caseDir, requests, sources, anchorRule };
}

function pick(entry: {
  id: string;
  file: string;
  sha256: string;
  inGit: boolean;
}): Omit<CaseSourceStatus, 'status'> {
  return { id: entry.id, file: entry.file, sha256: entry.sha256, inGit: entry.inGit };
}

// ─── Run options ─────────────────────────────────────────────────────────────

/** The only runtime capability the synthesis steps need. */
export type EvaluationRuntime = {
  launchSubagent(request: SubagentRequest): Promise<SubagentResult>;
};

export interface EvaluationBudgetView {
  snapshot(): { inputTokens: number; outputTokens: number; estimatedCostUsd: number };
}

export interface RunEvaluationCaseOptions {
  caseDir: string;
  /** Where runs are written; the run lands in `<outputRoot>/<caseId>/<runId>/`. */
  outputRoot: string;
  mode: EvaluationRunMode;
  resolvers: CaseResolvers;
  config?: EvaluationCaseConfigInput;
  /**
   * The date every workspace artifact carries; defaults to the clock's date in
   * Pacific time (America/Los_Angeles), so an evening run is not stamped with
   * tomorrow's UTC date. Timestamps (startedAt, recordedAt, run ids) stay UTC.
   */
  runDate?: IsoDate;
  /** Wall clock for the run record and events only. */
  clock?: () => Date;
  /** `git rev-parse HEAD` as the CLI read it; "unknown" otherwise. */
  gitHead?: string;
  extraction?: { maxPages?: number; timeoutMs?: number };
  synthesisLimits?: { maxElapsedMs: number; maxOutputTokens?: number };
  /** Live mode: the runtime, its authorization, and what to call the provider. */
  live?: {
    runtime: EvaluationRuntime;
    authorization: unknown;
    /** Bytes of the authorization file, for its hash; the parsed object alone otherwise. */
    authorizationBytes?: Buffer | string;
    /**
     * The ledger of authorizations that paid for a live run: one file per
     * authorization, in a directory that does not depend on outputRoot, so
     * changing --out cannot make a spent authorization look unused. The CLI
     * always passes one. Without it only outputRoot's case directory is
     * checked.
     */
    ledgerDir?: string;
    provider: { adapter: { name: string; version: string; profile: string }; models: string[] };
    budget?: EvaluationBudgetView;
    /**
     * PB-049: explicit injection of the PB-038 semantic-support reviewer.
     * Honored in live mode only; a dry run never configures a reviewer and
     * its reviewer-less limitation note stays byte-for-byte as before.
     */
    supportReviewer?: PassageSupportReviewer;
  };
  /** The externally supplied RunReference file: hashed, never read. */
  referencePath?: string;
  /**
   * PB-048 diagnostic recorder (e.g. the Langfuse export sink). When set,
   * PB-038 claim verification emits its boundary events onto it with this
   * run's id; a recorder failure never affects the run itself.
   */
  diagnostics?: DiagnosticRecorder;
  signal?: AbortSignal;
  /**
   * PB-053: allow a live run when an earlier live run of this case already sent
   * a request. Even then, an authorization that already paid is refused.
   */
  allowRerun?: boolean;
  onEvent?: (event: RunEvent) => void;
}

export interface RunEvaluationCaseResult {
  runId: string;
  runDir: string;
  recordPath: string;
  record: EvaluationRunRecord;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const packageInfo = (() => {
  const raw = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
    name: string;
    version: string;
    dependencies?: Record<string, string>;
  };
  return {
    name: raw.name,
    version: raw.version,
    harnessVersion: raw.dependencies?.['@deepseek-ai/dsh'] ?? 'unknown',
  };
})();

const stamp = (date: Date): string => `${date.toISOString().replace(/[-:]/g, '').slice(0, 15)}Z`;

/** Exclusive create + fsync, the smoke test's rule: never silently reuse an attempt. */
/** The run-date time zone (PB-053): the team and the sponsor are in California. */
export const RUN_DATE_TIME_ZONE = 'America/Los_Angeles';

/** `YYYY-MM-DD` for an instant in Pacific time. */
export function pacificDate(instant: Date): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: RUN_DATE_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(instant);
  const part = (type: string): string => parts.find((entry) => entry.type === type)!.value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

function writeOnce(path: string, value: unknown): void {
  const descriptor = openSync(path, 'wx', 0o600);
  try {
    writeFileSync(descriptor, `${JSON.stringify(value, null, 2)}\n`);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function writeJson(path: string, value: unknown): void {
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(temporary, path);
}

const toPosix = (path: string): string => path.replaceAll('\\', '/');

const unavailable = (reason: string): Metric => ({ value: 'unavailable', reason });
const measured = (value: number, note?: string, floor = false): Metric => ({
  value,
  floor,
  ...(note !== undefined ? { note } : {}),
});

const LAW_DOMAINS = new Set(['land_use', 'standards']);

/** The lookup stages that can propose each catalog domain, for the per-field reasons. */
const STAGE_DOMAINS: ReadonlyMap<string, readonly string[]> = new Map([
  ['parcel', ['PB-024', 'PB-025', 'PB-026']],
  ['ownership', ['PB-025']],
  ['assessment', ['PB-025']],
  ['jurisdiction', ['PB-024']],
  ['physical', ['PB-026']],
  ['land_use', ['PB-028', 'PB-029']],
  ['standards', ['PB-029']],
]);

const summarizeStageOutcome = (result: unknown): string => {
  if (typeof result !== 'object' || result === null) return 'unknown';
  if ('kind' in result && typeof result.kind === 'string') return result.kind;
  if ('aspects' in result && Array.isArray(result.aspects)) {
    const permitting = (result.aspects as { aspect: string; outcome: string }[]).find(
      (aspect) => aspect.aspect === 'permittingJurisdiction',
    );
    return permitting ? `permittingJurisdiction:${permitting.outcome}` : 'normalized';
  }
  return 'unknown';
};

type StageOutcome =
  | SubjectLocationOutcome
  | ParcelAssessorOutcome
  | SiteGisOutcome
  | ZoningPlanningOutcome
  | CodeStatuteOutcome;

function landUseDetail(outcome: LandUseFieldOutcome): string {
  switch (outcome.kind) {
    case 'refused':
      return outcome.reason;
    case 'planned':
      return `${outcome.evidenceCount} evidence item(s), ${outcome.requestBytes} request bytes; assignment ${outcome.assignmentSha256}`;
    case 'adopted':
      return `resolutionStatus ${outcome.resolutionStatus}${outcome.requiresLegalCounsel ? '; legal counsel requested' : ''}; ${outcome.adoption.reusedEvidenceIds.length}/${outcome.adoption.evidenceIds.length} evidence reused`;
    case 'failed':
      return `${outcome.stage}: ${outcome.reason}`;
  }
}

function standardsDetail(outcome: StandardsFieldOutcome): string {
  switch (outcome.kind) {
    case 'waiver-only':
    case 'refused':
    case 'precondition-failed':
      return outcome.reason;
    case 'planned':
      return `${outcome.evidenceCount} evidence item(s), ${outcome.requestBytes} request bytes; assignment ${outcome.assignmentSha256}`;
    case 'adopted':
      return `resolutionStatus ${outcome.resolutionStatus}${outcome.requiresLegalCounsel ? '; legal counsel requested' : ''}; ${outcome.adoption.reusedEvidenceIds.length}/${outcome.adoption.evidenceIds.length} evidence reused`;
    case 'waiver-reading-rejected':
      return `reading rested only on waiver evidence ${outcome.waiverEvidenceIds.join(', ')}`;
    case 'normalization-rejected':
      return `normalization-rejected: ${outcome.reason}`;
    case 'deterministic-skipped':
      return `deterministic-skipped: ${outcome.reason}`;
    case 'failed':
      return `${outcome.stage}: ${outcome.reason}`;
  }
}

const STANDARDS_LAUNCHED = new Set<StandardsFieldOutcome['kind']>([
  'adopted',
  'waiver-reading-rejected',
  // Scope 4: count post-launch normalization-rejected outcomes; pre-launch ones have no usage
  // and are excluded below.
  'normalization-rejected',
  'failed',
]);

/** Usage totals from a standards synthesis, which reports none of its own. */
function standardsUsage(synthesis: StandardsSynthesis): {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  incomplete: boolean;
} {
  const totals = {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    estimatedCostUsd: 0,
    incomplete: false,
  };
  for (const outcome of synthesis.outcomes) {
    if (!STANDARDS_LAUNCHED.has(outcome.kind)) continue;
    const usage: UsageSnapshot | undefined = 'usage' in outcome ? outcome.usage : undefined;
    // Scope 4: a pre-launch normalization-rejected outcome has no usage; don't count it as a
    // request (the model was never called).  Post-launch ones carry usage and are counted.
    if (outcome.kind === 'normalization-rejected' && usage === undefined) continue;
    // A launch refused before anything was sent is not a request (code review fix).
    if (outcome.kind === 'failed' && outcome.notSent === true) continue;
    totals.requests += 1;
    if (usage === undefined || usage.inputTokens === undefined) totals.incomplete = true;
    totals.inputTokens += usage?.inputTokens ?? 0;
    totals.outputTokens += usage?.outputTokens ?? 0;
    totals.estimatedCostUsd =
      Math.round((totals.estimatedCostUsd + (usage?.estimatedCostUsd ?? 0)) * 1e6) / 1e6;
  }
  return totals;
}

// ─── The run ─────────────────────────────────────────────────────────────────

/**
 * Per-launch synthesis limits. The prompt makes the model echo every supplied
 * fact, source and passage, so the smallest valid Sanger reply runs to about
 * 6,900 tokens (standards.allowed_uses); a lower cap pays for replies that are
 * then rejected as truncated. The timeout is ClaudeConfig's maximum. The CLI
 * builds the live adapter from these same numbers.
 */
export const DEFAULT_SYNTHESIS_LIMITS = {
  maxElapsedMs: 120_000,
  maxOutputTokens: 16_384,
} as const;

/**
 * Run the case. Resolves with the final record for `completed` and
 * `failed-partial` runs; rejects after writing an `interrupted` record when
 * the run could not go on.
 */
export async function runEvaluationCase(
  options: RunEvaluationCaseOptions,
): Promise<RunEvaluationCaseResult> {
  const clock = options.clock ?? (() => new Date());
  const config = EvaluationCaseConfig.parse(options.config ?? {});
  const loaded = loadEvaluationCase(options.caseDir, config);
  const runDate = IsoDate.parse(options.runDate ?? pacificDate(clock()));
  const extraction = { maxPages: options.extraction?.maxPages ?? 500 };
  const extractionTimeoutMs = options.extraction?.timeoutMs ?? 30_000;
  const synthesisLimits = options.synthesisLimits ?? DEFAULT_SYNTHESIS_LIMITS;

  // Live mode is refused before any directory exists.
  let authorization: LiveAuthorization | null = null;
  let authorizationSha256: string | null = null;
  let authorizationId: string | null = null;
  if (options.mode === 'live') {
    if (options.live === undefined) {
      throw new LiveModeRefused(
        'live mode needs a runtime and an authorization; none was supplied',
      );
    }
    const parsed = LiveAuthorization.safeParse(options.live.authorization);
    if (!parsed.success) {
      throw new LiveModeRefused(
        `the authorization does not parse: ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`,
      );
    }
    if (parsed.data.caseId !== loaded.caseId) {
      throw new LiveModeRefused(
        `the authorization is for case ${parsed.data.caseId}, not ${loaded.caseId}`,
      );
    }
    // The authorization's date is checked against the clock, not only the
    // run date, which the caller sets (--run-date): a past authorization
    // cannot be replayed by naming its date.
    const today = pacificDate(clock());
    if (parsed.data.date !== today) {
      throw new LiveModeRefused(
        `the authorization is dated ${parsed.data.date}, but today (Pacific) is ${today}; a live run happens on the date its authorization approves. Nothing was run`,
      );
    }
    // PB-053: the authorization's date is the run date it approves.
    if (parsed.data.date !== runDate) {
      throw new LiveModeRefused(
        `the authorization is dated ${parsed.data.date} but the run date is ${runDate}; an authorization approves one run on its own date. Nothing was run`,
      );
    }
    authorization = parsed.data;
    authorizationSha256 = sha256Of(
      options.live.authorizationBytes ?? JSON.stringify(options.live.authorization),
    );
    // What identifies an authorization for reuse: its parsed contents, so
    // reformatting the file (whitespace, key order) does not make it new.
    authorizationId = sha256Of(stableStringify(parsed.data));
  } else if (options.live !== undefined) {
    throw new LiveModeRefused('a dry run takes no live runtime; drop `live` or set mode to live');
  }

  // The comparison slot: hash the reference file, never read it.
  let reference: EvaluationRunRecord['comparison']['reference'] = 'not supplied';
  if (options.referencePath !== undefined) {
    const path = resolve(options.referencePath);
    if (!existsSync(path) || !statSync(path).isFile()) {
      throw new EvaluationCaseError(`reference file ${path} does not exist`);
    }
    reference = { path: toPosix(path), sha256: sha256Of(readFileSync(path)), contentsRead: false };
  }

  // Run directory: a new id every time, never reused.
  const caseRoot = join(resolve(options.outputRoot), loaded.caseId);
  mkdirSync(caseRoot, { recursive: true });
  const priorRunIds = readdirSync(caseRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^\d{8}T\d{6}Z-[a-f0-9]{8}$/.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  // PB-053: a second live run of a case stops before anything is sent. A prior
  // live run that sent at least one request (its live-attempt.json exists)
  // blocks the next one unless the caller passes allowRerun, and one
  // authorization never pays for two runs, override or not. The guard reads
  // the case directory, not the new run's, since every run gets a new one.
  const ledgerDir = options.mode === 'live' ? options.live?.ledgerDir : undefined;
  const claimPath =
    ledgerDir !== undefined && authorizationId !== null
      ? join(resolve(ledgerDir), `${authorizationId}.json`)
      : undefined;
  if (authorizationSha256 !== null) {
    const spentRuns: string[] = [];
    if (ledgerDir !== undefined) {
      for (const entry of readLedger(resolve(ledgerDir))) {
        if (entry.authorizationId === authorizationId) {
          throw new LiveModeRefused(
            `this authorization already paid for live run ${entry.runId ?? '(unnamed)'} under ${entry.outputRoot}, recorded in ${entry.path}; a further paid run needs a new authorization. Nothing was run`,
          );
        }
        if (entry.caseId === loaded.caseId && entry.runId !== undefined) {
          spentRuns.push(entry.runId);
        }
      }
    }
    for (const priorId of priorRunIds) {
      const priorAttempt = join(caseRoot, priorId, 'live-attempt.json');
      if (!existsSync(priorAttempt)) continue;
      let used: unknown;
      let usedId: unknown;
      try {
        const prior = JSON.parse(readFileSync(priorAttempt, 'utf8')) as {
          authorizationSha256?: unknown;
          authorizationId?: unknown;
        };
        used = prior.authorizationSha256;
        usedId = prior.authorizationId;
      } catch {
        throw new LiveModeRefused(
          `run ${priorId} has an unreadable live-attempt.json, so it cannot be shown that this authorization is unused; nothing was run`,
        );
      }
      if (used === authorizationSha256 || usedId === authorizationId) {
        throw new LiveModeRefused(
          `this authorization already paid for live run ${priorId}; a further paid run needs a new authorization. Nothing was run`,
        );
      }
      if (!spentRuns.includes(priorId)) spentRuns.push(priorId);
    }
    spentRuns.sort();
    if (spentRuns.length > 0 && options.allowRerun !== true) {
      throw new LiveModeRefused(
        `case ${loaded.caseId} already has a live run that sent requests (${spentRuns.join(', ')}); pass --allow-rerun with a new authorization to spend again. Nothing was run`,
      );
    }
  }
  // Claim the authorization in the ledger (exclusive create) before the run
  // directory exists: two runs started at once cannot both claim it. A run
  // that ends without sending a request gives the claim back.
  if (claimPath !== undefined) {
    mkdirSync(resolve(ledgerDir!), { recursive: true });
    try {
      writeFileSync(
        claimPath,
        `${JSON.stringify({ formatVersion: 1, caseId: loaded.caseId, authorizationId, authorizationSha256, outputRoot: toPosix(resolve(options.outputRoot)), claimedAt: clock().toISOString() })}\n`,
        { flag: 'wx' },
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new LiveModeRefused(
          `this authorization was claimed by another live run at the same time (${claimPath}); a further paid run needs a new authorization. Nothing was run`,
        );
      }
      throw error;
    }
  }
  const startedAtDate = clock();
  let runId = '';
  let runDir = '';
  for (let attempt = 0; attempt < 8; attempt += 1) {
    runId = `${stamp(startedAtDate)}-${randomBytes(4).toString('hex')}`;
    runDir = join(caseRoot, runId);
    try {
      mkdirSync(runDir);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt === 7) throw error;
    }
  }
  if (claimPath !== undefined) {
    const claim = JSON.parse(readFileSync(claimPath, 'utf8')) as Record<string, unknown>;
    writeFileSync(claimPath, `${JSON.stringify({ ...claim, runId })}\n`);
  }
  const eventsPath = join(runDir, 'events.jsonl');
  const recordPath = join(runDir, 'run-record.json');
  const assemblagePath = join(runDir, 'assemblage.json');
  const attemptPath = join(runDir, 'live-attempt.json');
  const receiptPath = join(runDir, 'live-receipt.json');
  const workspacesRoot = join(runDir, 'workspaces');
  mkdirSync(workspacesRoot);

  const emit = (
    event: RunEvent['event'],
    taskId: string | null,
    detail: Record<string, unknown> = {},
  ): void => {
    const line = RunEvent.parse({ at: clock().toISOString(), runId, event, taskId, detail });
    appendFileSync(eventsPath, `${JSON.stringify(line)}\n`);
    options.onEvent?.(line);
  };

  const resolversUsed = new Map<string, { stage: string; name: string; version: string }>();
  const stagesRun = new Set<string>();
  const synthesisStepsRun = new Set<string>();
  const limitations = new Set<string>([
    'The comparison system was not executed; its reference is supplied externally and read only by PB-044 scoring.',
    'Findings come from the fixed rules in src/evidence/finding-rules.ts: decideFindings reads value evidence, and decideAdoptedPackets adds an adopted synthesis reading only after code types it (Table 2-3 standards through normalizeDevelopmentStandard). PB-040 field discipline may replace them.',
  ]);
  /**
   * The verification limitation states the reviewer truthfully: identical to
   * the historical wording whenever no reviewer was injected (every dry run,
   * and a live run without one), and naming the reviewer when PB-049's
   * explicit injection is active in live mode.
   */
  const injectedReviewer = options.mode === 'live' ? options.live?.supportReviewer : undefined;
  // The reviewer as verification sees it: the same identity and spending, but
  // a call is refused once the run is aborted and is preceded by the attempt
  // marker, so a run whose first request is a review still counts as paid.
  const liveReviewer: (PassageSupportReviewer & { readonly spending: unknown }) | undefined =
    injectedReviewer === undefined
      ? undefined
      : {
          name: injectedReviewer.name,
          version: injectedReviewer.version,
          get spending(): unknown {
            return 'spending' in injectedReviewer ? injectedReviewer.spending : undefined;
          },
          reviewSupport: (request) => {
            if (options.signal?.aborted) {
              throw new EvaluationInterrupt('aborted before a support review');
            }
            markAttempt({ role: 'support-reviewer', limits: null });
            return injectedReviewer.reviewSupport(request);
          },
        };
  const reviewerInLive = (): PassageSupportReviewer | undefined => liveReviewer;
  const verificationLimitation = (): string => {
    const reviewer = reviewerInLive();
    const records =
      options.resolvers.savedRecords === undefined
        ? ''
        : " A value read from a saved lookup record is 'verified' when the case's saved-record reader re-derives the same value from the hash-checked record; no reviewer judges it.";
    if (reviewer === undefined) {
      return records === ''
        ? 'Claim verification ran without a support reviewer, so no claim is verified; verdicts are unverifiable, unsupported, or contradicted.'
        : `Claim verification ran without a support reviewer, so no document passage is verified.${records}`;
    }
    return `Claim verification used support reviewer ${reviewer.name} ${reviewer.version}: a 'verified' verdict on a document passage rests on its structured review of one bounded model call per claim, not on deterministic proof.${records}`;
  };
  /**
   * A reviewer that itemizes its own spend (the PB-049 Claude adapter does;
   * the seam does not require it). A reviewer without it still verifies, and
   * its spend lands in the run budget's recorded metric instead of the
   * engine's own totals.
   */
  const reviewerSpending = (
    reviewer: PassageSupportReviewer | undefined,
  ): {
    requests: number;
    inputTokens: number;
    outputTokens: number;
    estimatedCostUsd: number;
    incomplete: boolean;
  } | null => {
    if (reviewer === undefined || !('spending' in reviewer)) return null;
    const spending: unknown = reviewer.spending;
    return typeof spending === 'object' && spending !== null
      ? (spending as {
          requests: number;
          inputTokens: number;
          outputTokens: number;
          estimatedCostUsd: number;
          incomplete: boolean;
        })
      : null;
  };
  const usage = {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    estimatedCostUsd: 0,
    incomplete: false,
  };
  let failures = 0;
  const failedFieldIds: string[] = [];
  let attempted = false;

  const tasks: TaskRecord[] = loaded.requests.map((entry) => ({
    taskId: entry.request.taskId,
    requestFile: entry.file,
    role: entry.role,
    apn: entry.apn,
    status: 'pending',
    workspacePath: null,
    extraction: null,
    stages: [],
    synthesis: [],
    fields: [],
    attemptedFieldIds: [],
    remainingFieldIds: [],
    resultPath: null,
    verificationPath: null,
    verification: null,
    capturedSources: [],
    error: null,
  }));

  let status: EvaluationRunRecord['status'] = 'running';
  let finishedAt: string | null = null;
  let runError: string | null = null;

  const record = (): EvaluationRunRecord => {
    const dryRun = options.mode === 'dry-run';
    const floorNote = usage.incomplete
      ? 'a floor: at least one launch reported no usage, so the adapter counted its reservation and this total is a lower bound'
      : undefined;
    const tokens = (value: number): Metric =>
      dryRun
        ? unavailable('dry run: no request was sent, so there is no usage to measure')
        : measured(value, floorNote, usage.incomplete);
    return EvaluationRunRecord.parse({
      formatVersion: EVALUATION_RUN_FORMAT,
      caseId: loaded.caseId,
      runId,
      mode: options.mode,
      status,
      startedAt: startedAtDate.toISOString(),
      finishedAt,
      priorRunIds,
      engine: {
        packageName: packageInfo.name,
        packageVersion: packageInfo.version,
        gitHead: options.gitHead ?? 'unknown',
      },
      harness: { packageName: '@deepseek-ai/dsh', packageVersion: packageInfo.harnessVersion },
      provider: dryRun
        ? {
            adapter: null,
            models: [],
            note: 'dry run: no model adapter was constructed and nothing was launched',
          }
        : {
            adapter: options.live!.provider.adapter,
            models: options.live!.provider.models,
            note: 'model IDs are those of the configuration the runtime was built with',
          },
      tools: {
        resolvers: [...resolversUsed.values()],
        stagesRun: [...stagesRun],
        synthesisStepsRun: [...synthesisStepsRun],
        findingRules: 'decideFindings (src/evidence/finding-rules.ts), excluding PB-029 quotations',
        verification:
          reviewerInLive() === undefined
            ? 'PB-038 verifyTaskClaims without a support reviewer'
            : `PB-038 verifyTaskClaims with support reviewer ${reviewerInLive()!.name} ${reviewerInLive()!.version}`,
      },
      configuration: {
        caseDir: toPosix(loaded.caseDir),
        runDate,
        extraction,
        synthesisLimits,
        fallbackZoningDistricts: config.fallbackZoningDistricts,
        budget:
          authorization === null
            ? null
            : { ceilingUsd: authorization.ceilingUsd, maxRequests: authorization.maxRequests },
        authorizationSha256,
        sources: loaded.sources,
      },
      tasks,
      metrics: {
        wallTimeMs: measured(
          Math.max(
            0,
            (finishedAt ? Date.parse(finishedAt) : clock().getTime()) - startedAtDate.getTime(),
          ),
          finishedAt ? undefined : 'the run is still in progress',
        ),
        modelRequests: measured(
          usage.requests,
          dryRun ? 'dry run: nothing was launched' : 'launches the synthesis steps sent',
        ),
        inputTokens: tokens(usage.inputTokens),
        outputTokens: tokens(usage.outputTokens),
        estimatedCostUsd: tokens(usage.estimatedCostUsd),
        retries: measured(0, 'by design: the Claude adapter never retries'),
        failures: measured(
          failures,
          'stages, synthesis steps, per-field synthesis launches, and tasks that threw',
        ),
        failedFieldIds: [...failedFieldIds],
        budgetRecordedCostUsd: dryRun
          ? unavailable('dry run: no budget controller was constructed')
          : options.live!.budget === undefined
            ? unavailable('no budget controller was supplied to the runner')
            : measured(
                options.live!.budget.snapshot().estimatedCostUsd,
                'what the PB-014 controller recorded: measured usage, or the reservation when the provider reported none',
              ),
      },
      limitations: [...limitations, verificationLimitation()],
      comparison: {
        status: 'not-executed',
        note: 'The comparison system (the stakeholder report) was not executed; its reference is supplied externally as a PB-044 RunReference file, whose contents the engine never reads.',
        reference,
      },
      artifacts: {
        events: 'events.jsonl',
        assemblage: 'assemblage.json',
        liveAttempt: existsSync(attemptPath) ? 'live-attempt.json' : null,
        liveReceipt: existsSync(receiptPath) ? 'live-receipt.json' : null,
      },
      error: runError,
    });
  };

  const save = (): EvaluationRunRecord => {
    const current = record();
    writeJson(recordPath, current);
    return current;
  };
  const saveAssemblage = (): void => {
    writeJson(
      assemblagePath,
      AssemblageManifest.parse({
        formatVersion: 'evaluation-assemblage-1',
        caseId: loaded.caseId,
        runId,
        anchorRule: loaded.anchorRule,
        tasks: tasks.map((task) => ({
          taskId: task.taskId,
          role: task.role,
          apn: task.apn,
          requestFile: task.requestFile,
          workspacePath: task.workspacePath,
        })),
      }),
    );
  };

  emit('run-started', null, { mode: options.mode, caseDir: toPosix(loaded.caseDir), runDate });
  emit('case-loaded', null, {
    requests: loaded.requests.map((entry) => entry.file),
    sources: loaded.sources.map((source) => ({ id: source.id, status: source.status })),
  });
  save();
  saveAssemblage();

  // The live runtime, guarded by the durable attempt marker.
  const runtime: EvaluationRuntime | undefined =
    options.live === undefined
      ? undefined
      : {
          launchSubagent: async (request) => {
            if (options.signal?.aborted) throw new EvaluationInterrupt('aborted before a launch');
            markAttempt({ role: request.role, limits: request.limits });
            return options.live!.runtime.launchSubagent(request);
          },
        };

  // Written (exclusive create, fsync) before the first request of any kind,
  // synthesis or support review, so the re-run guard sees every paid run.
  function markAttempt(firstRequest: { role: string; limits: unknown }): void {
    if (attempted) return;
    writeOnce(attemptPath, {
      formatVersion: 1,
      caseId: loaded.caseId,
      runId,
      recordedAt: clock().toISOString(),
      authorization,
      authorizationSha256,
      authorizationId,
      firstRequest,
    });
    attempted = true;
  }

  const checkInterrupt = (): void => {
    if (options.signal?.aborted) throw new EvaluationInterrupt('the run was aborted');
  };
  const isInterrupt = (error: unknown): boolean =>
    error instanceof EvaluationInterrupt || options.signal?.aborted === true;

  try {
    for (const [index, entry] of loaded.requests.entries()) {
      checkInterrupt();
      const task = tasks[index]!;
      task.status = 'running';
      emit('task-started', task.taskId, { requestFile: entry.file, role: entry.role });
      save();
      try {
        await runTask(entry, task);
        task.status = 'completed';
        emit('task-completed', task.taskId, {
          attempted: task.attemptedFieldIds.length,
          remaining: task.remainingFieldIds.length,
        });
      } catch (error) {
        if (isInterrupt(error)) {
          task.status = 'interrupted';
          task.error = describe(error);
          throw error;
        }
        // A failed stage already counted itself.
        if (task.error === null) failures += 1;
        task.status = 'failed';
        task.error = task.error ?? describe(error);
        emit('task-failed', task.taskId, { error: task.error });
      }
      save();
      saveAssemblage();
    }
    // A stage that failed inside a completed task still makes the run partial.
    status = tasks.every(
      (task) =>
        task.status === 'completed' && task.stages.every((stage) => stage.status !== 'failed'),
    )
      ? 'completed'
      : 'failed-partial';
    finishedAt = clock().toISOString();
    if (options.live !== undefined) writeReceipt();
    releaseUnusedClaim();
    emit('run-completed', null, { status, failures });
    const final = save();
    return { runId, runDir, recordPath, record: final };
  } catch (error) {
    status = 'interrupted';
    finishedAt = clock().toISOString();
    runError = describe(error);
    // PB-053: an interrupted live run always leaves a receipt, even one that
    // records zero requests, so the person who pressed Ctrl+C sees what was sent.
    if (options.live !== undefined) writeReceipt();
    releaseUnusedClaim();
    emit('run-interrupted', null, { error: runError });
    save();
    throw error;
  }

  /** A run that sent nothing did not spend its authorization: give the claim back. */
  function releaseUnusedClaim(): void {
    if (claimPath !== undefined && !attempted) rmSync(claimPath, { force: true });
  }

  function writeReceipt(): void {
    if (existsSync(receiptPath)) return;
    writeOnce(receiptPath, {
      formatVersion: 1,
      caseId: loaded.caseId,
      runId,
      status,
      recordedAt: clock().toISOString(),
      requests: usage.requests,
      usage: {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        estimatedCostUsd: usage.estimatedCostUsd,
        floor: usage.incomplete,
      },
      budgetRecorded: options.live?.budget?.snapshot() ?? null,
    });
  }

  // ─── One request ──────────────────────────────────────────────────────────

  async function runTask(entry: LoadedCaseRequest, task: TaskRecord): Promise<void> {
    const { request } = entry;
    const taskId = request.taskId;
    const requested = request.requestedFieldIds;

    // Workspace in the stakeholder format the stages require.
    const built = buildDocumentManifestFromRequest(request, loaded.caseDir, {
      now: () => new Date(`${runDate.slice(0, 10)}T00:00:00.000Z`),
    });
    if (!built.ok) throw new Error(`document manifest failed: ${JSON.stringify(built.errors)}`);
    const initialized = initializeStakeholderWorkspace(request, built.manifest, workspacesRoot, {
      now: () => new Date(`${runDate.slice(0, 10)}T00:00:00.000Z`),
    });
    if (!initialized.ok) {
      throw new Error(`workspace initialization failed: ${JSON.stringify(initialized.errors)}`);
    }
    const ws = initialized.workspacePath;
    task.workspacePath = toPosix(relative(runDir, ws));
    save();

    // PB-020 runs for every request so PB-038 has an extraction snapshot to bind to.
    checkInterrupt();
    // Sources already captured in this workspace (PB-064 — a resumed task's
    // earlier attempt may have captured) are extracted beside the
    // caller-supplied documents so PB-038 can bind to them. Sources captured
    // later, during this run's stages, are listed after the stages finish.
    const hasCaptured = existsSync(join(ws, CAPTURED_MANIFEST_PATH));
    const extractOptions = {
      maxPages: extraction.maxPages,
      timeoutMs: extractionTimeoutMs,
      ...(hasCaptured ? { capturedManifestPath: CAPTURED_MANIFEST_PATH } : {}),
    };
    const extracted = await extractWorkspaceDocuments(ws, taskId, loaded.caseDir, extractOptions);
    task.extraction = {
      relativePath: extracted.relativePath,
      documents: extracted.results.map((result) => ({
        documentId: result.baseline.documentId,
        status: result.status,
      })),
    };
    stagesRun.add('PB-020');
    emit('extraction-completed', taskId, {
      relativePath: extracted.relativePath,
      documents: task.extraction.documents,
    });
    save();

    const context: CaseResolverContext = {
      caseDir: loaded.caseDir,
      request,
      extractions: extracted.results,
      sources: loaded.sources,
      config,
    };
    const stageArtifacts: string[] = [];
    /** Which cards stored evidence for each field. */
    const producers = new Map<string, Set<string>>();
    /** Why a stage could not answer: per field (GIS coverage gaps) and per stage (unavailable, not-found). */
    const fieldNotes = new Map<string, string[]>();
    const stageNotes: { card: string; text: string }[] = [];
    let lawEvidenceIds = new Set<string>();

    /**
     * Run one lookup stage. A fatal stage's failure fails the task (PB-024:
     * every later stage needs its location). Any other stage's failure,
     * including a resolver that cannot be built, is recorded on the stage,
     * counted, and named in the reasons of the fields that stage serves;
     * the task goes on without it and the run ends `failed-partial`.
     */
    const runStage = async <R extends { name: string; version: string }, T extends StageOutcome>(
      card: string,
      name: string,
      build: () => R,
      lookup: (resolver: R) => Promise<T>,
      fatal = false,
    ): Promise<T | undefined> => {
      checkInterrupt();
      const stage: StageRecord = {
        card,
        name,
        status: 'completed',
        resolver: null,
        outcome: null,
        artifactPath: null,
        stored: 0,
        dropped: 0,
        conflicts: 0,
        note: null,
        error: null,
      };
      try {
        const resolver = build();
        stage.resolver = { name: resolver.name, version: resolver.version };
        resolversUsed.set(`${card}:${resolver.name}`, {
          stage: card,
          name: resolver.name,
          version: resolver.version,
        });
        const outcome = await lookup(resolver);
        stage.outcome = summarizeStageOutcome(outcome.result);
        stage.artifactPath = outcome.relativePath;
        stageArtifacts.push(outcome.relativePath);
        const { batch, droppedFieldIds } = limitToRequested(outcome.proposals, requested);
        stage.dropped = droppedFieldIds.length;
        if (batch.sources.length || batch.facts.length) {
          const ingested = ingestResearchBatch(ws, taskId, {
            kind: 'stage-proposals',
            proposals: batch,
          });
          if (ingested.kind === 'stage-proposals') stage.conflicts = ingested.conflicts.length;
          stage.stored = batch.evidence.length;
          for (const item of batch.evidence) {
            const set = producers.get(item.subjectId) ?? new Set<string>();
            set.add(card);
            producers.set(item.subjectId, set);
          }
        }
        if ('searchNote' in outcome.result) stage.note = outcome.result.searchNote;
        else if ('reason' in outcome.result) stage.note = outcome.result.reason;
        if (stage.note !== null && stage.outcome !== null && !stage.outcome.startsWith('found')) {
          stageNotes.push({ card, text: `${card} ${stage.outcome}: ${stage.note}` });
        }
        if ('coverageGaps' in outcome.result) {
          for (const gap of outcome.result.coverageGaps) {
            for (const fieldId of gap.fieldIds) {
              const notes = fieldNotes.get(fieldId) ?? [];
              notes.push(`${card} layer ${gap.layer} ${gap.coverage}: ${gap.note ?? 'no note'}`);
              fieldNotes.set(fieldId, notes);
            }
          }
          for (const layer of outcome.result.unconfirmed) {
            for (const fieldId of layer.fieldIds) {
              const notes = fieldNotes.get(fieldId) ?? [];
              notes.push(`${card} layer ${layer.layer} unconfirmed: ${layer.reason}`);
              fieldNotes.set(fieldId, notes);
            }
          }
        }
        stagesRun.add(card);
        task.stages.push(stage);
        emit('stage-completed', taskId, {
          card,
          outcome: stage.outcome,
          stored: stage.stored,
          dropped: stage.dropped,
          conflicts: stage.conflicts,
        });
        save();
        return outcome;
      } catch (error) {
        if (isInterrupt(error)) throw error;
        stage.status = 'failed';
        stage.error = describe(error);
        task.stages.push(stage);
        failures += 1;
        emit('stage-failed', taskId, { card, error: stage.error });
        if (!fatal) {
          stageNotes.push({ card, text: `${card} ${name} failed: ${stage.error}` });
          save();
          return undefined;
        }
        save();
        task.error = `${card} ${name} failed: ${stage.error}`;
        throw error;
      }
    };

    const location = (await runStage(
      'PB-024',
      'subject location',
      () => options.resolvers.jurisdiction(context),
      (resolver) => normalizeSubjectLocation(ws, taskId, { resolver, retrievedOn: runDate }),
      true,
    ))!;
    const common = { locationPath: location.relativePath, retrievedOn: runDate };
    await runStage(
      'PB-025',
      'parcel assessor',
      () => options.resolvers.assessor(context),
      (resolver) => lookupParcelAssessor(ws, taskId, { ...common, resolver }),
    );
    await runStage(
      'PB-026',
      'site GIS',
      () => options.resolvers.gis(context),
      (resolver) => lookupSiteGis(ws, taskId, { ...common, resolver }),
    );
    const zoning = await runStage(
      'PB-028',
      'zoning and planning',
      () => options.resolvers.zoning(context),
      (resolver) => lookupZoningPlanning(ws, taskId, { ...common, resolver }),
    );

    const lawFields = requested.filter((id) => LAW_DOMAINS.has(getField(id)?.domain ?? ''));
    let law: CodeStatuteOutcome | undefined;
    // Hoisted so runStandardsSynthesis can receive zoneDesignation (Scope 1).
    let zoningDistricts: string[] = [];
    if (lawFields.length > 0) {
      const fromZoning = [
        ...new Set(
          (zoning?.proposals.evidence ?? [])
            .filter((item) => item.subjectId === 'land_use.base_zoning_code')
            .map((item) => item.fact.value),
        ),
      ];
      zoningDistricts = fromZoning.length > 0 ? fromZoning : config.fallbackZoningDistricts;
      law = await runStage(
        'PB-029',
        'code and statute search',
        () => options.resolvers.law(context),
        (resolver) =>
          searchCodesAndStatutes(ws, taskId, {
            ...common,
            resolver,
            zoningDistricts,
            relatedJurisdictions: config.relatedJurisdictions,
          }),
      );
      const lawStage = task.stages.at(-1)!;
      lawStage.note = [
        lawStage.note,
        `zoningDistricts ${JSON.stringify(zoningDistricts)} (${fromZoning.length > 0 ? 'from PB-028' : 'case fallback'})`,
      ]
        .filter((part) => part !== null)
        .join('; ');
      if (law !== undefined) {
        lawEvidenceIds = new Set(law.proposals.evidence.map((item) => item.evidenceId));
        ingestDeterministicDensity(ws, taskId, zoningDistricts[0]);
        if (requested.includes(ALLOWED_USES_FIELD) && options.resolvers.useTable !== undefined) {
          let note: string;
          try {
            const table = await options.resolvers.useTable(context);
            context.useTable = table;
            const result = ingestUseTable(ws, taskId, table, zoningDistricts);
            if (result.kind === 'skipped') {
              note = `PB-059 ${ALLOWED_USES_FIELD} not read from the use table: ${result.reason}`;
            } else {
              note = `PB-059 ${ALLOWED_USES_FIELD}: ${result.evidenceIds.length} uses read from ${table.spec.title}, column ${result.column}`;
              const set = producers.get(ALLOWED_USES_FIELD) ?? new Set<string>();
              set.add('PB-059');
              producers.set(ALLOWED_USES_FIELD, set);
            }
          } catch (error) {
            if (isInterrupt(error)) throw error;
            note = `PB-059 ${ALLOWED_USES_FIELD} not read from the use table: ${describe(error)}`;
          }
          lawStage.note = [lawStage.note, note].filter((part) => part !== null).join('; ');
        }
      }
    } else {
      task.stages.push({
        card: 'PB-029',
        name: 'code and statute search',
        status: 'skipped',
        resolver: null,
        outcome: null,
        artifactPath: null,
        stored: 0,
        dropped: 0,
        conflicts: 0,
        note: 'the request asks for no land_use.* or standards.* field',
        error: null,
      });
    }

    // Synthesis: PB-032 for land_use.*, PB-033 for standards.*.
    const handoffs: LandUseHandoffs = {
      ...(zoning !== undefined ? { zoning } : {}),
      ...(law !== undefined ? { law } : {}),
    };
    const synthesisByField = new Map<string, { step: string; kind: string; detail: string }>();
    const dryRun = options.mode === 'dry-run';
    const synthesisOptions = {
      dryRun,
      producedAt: runDate,
      recordedAt: runDate,
      jurisdictions: config.jurisdictions,
      limits: synthesisLimits,
    };
    const landUseFields = requested.filter((id) => getField(id)?.domain === 'land_use');
    if (landUseFields.length > 0) {
      const step = 'PB-032 runLandUseSynthesis';
      checkInterrupt();
      try {
        const synthesis: LandUseSynthesis = await runLandUseSynthesis(
          ws,
          taskId,
          { handoffs, ...(runtime !== undefined ? { runtime } : {}) },
          { ...synthesisOptions, fieldIds: landUseFields },
        );
        synthesisStepsRun.add(step);
        usage.requests += synthesis.usage.requests;
        usage.inputTokens += synthesis.usage.inputTokens;
        usage.outputTokens += synthesis.usage.outputTokens;
        usage.estimatedCostUsd =
          Math.round((usage.estimatedCostUsd + synthesis.usage.estimatedCostUsd) * 1e6) / 1e6;
        usage.incomplete ||= synthesis.usage.incomplete;
        for (const outcome of synthesis.outcomes) {
          synthesisByField.set(outcome.fieldId, {
            step: 'PB-032',
            kind: outcome.kind,
            detail: landUseDetail(outcome),
          });
          // Scope 5: count per-field launch failures.
          if (outcome.kind === 'failed') {
            failures += 1;
            failedFieldIds.push(outcome.fieldId);
          }
        }
        task.synthesis.push({
          step,
          // Interrupted at a launch: the fields after it were never launched,
          // so the step did not complete (code review fix).
          status: synthesis.interrupted ? 'interrupted' : 'completed',
          dryRun,
          outcomes: synthesis.outcomes.map((outcome) => ({
            fieldId: outcome.fieldId,
            kind: outcome.kind,
            detail: landUseDetail(outcome),
          })),
          requests: synthesis.usage.requests,
          usage: dryRun
            ? null
            : {
                inputTokens: synthesis.usage.inputTokens,
                outputTokens: synthesis.usage.outputTokens,
                estimatedCostUsd: synthesis.usage.estimatedCostUsd,
                incomplete: synthesis.usage.incomplete,
              },
          note: dryRun
            ? 'dry run: assignments were built and measured; nothing was launched or written'
            : 'adopted through adoptLandUseResult inside the step (the function ingestResearchBatch("land-use-result") wraps); stage proposals were ingested first',
          error: null,
        });
        emit('synthesis-completed', taskId, {
          step,
          outcomes: synthesis.outcomes.map((outcome) => `${outcome.fieldId}:${outcome.kind}`),
        });
      } catch (error) {
        if (isInterrupt(error)) throw error;
        failures += 1;
        task.synthesis.push(failedSynthesis(step, dryRun, error));
        emit('synthesis-failed', taskId, { step, error: describe(error) });
      }
      save();
    }
    const standardsFields = requested.filter((id) => getField(id)?.domain === 'standards');
    if (standardsFields.length > 0) {
      const step = 'PB-033 runStandardsSynthesis';
      checkInterrupt();
      if (law === undefined) {
        task.synthesis.push({
          step,
          status: 'skipped',
          dryRun,
          outcomes: [],
          requests: null,
          usage: null,
          note: 'PB-029 did not run, so there is no law handoff',
          error: null,
        });
      } else {
        try {
          const synthesis = await runStandardsSynthesis(
            ws,
            taskId,
            {
              handoffs: { law },
              ...(runtime !== undefined ? { runtime } : {}),
              ...(zoningDistricts[0] !== undefined ? { zoneDesignation: zoningDistricts[0] } : {}),
            },
            { ...synthesisOptions, requestedFieldIds: requested },
          );
          synthesisStepsRun.add(step);
          const totals = standardsUsage(synthesis);
          usage.requests += totals.requests;
          usage.inputTokens += totals.inputTokens;
          usage.outputTokens += totals.outputTokens;
          usage.estimatedCostUsd =
            Math.round((usage.estimatedCostUsd + totals.estimatedCostUsd) * 1e6) / 1e6;
          usage.incomplete ||= totals.incomplete;
          for (const outcome of synthesis.outcomes) {
            synthesisByField.set(outcome.fieldId, {
              step: 'PB-033',
              kind: outcome.kind,
              detail: standardsDetail(outcome),
            });
            // Scope 5: count per-field launch failures.
            if (outcome.kind === 'failed') {
              failures += 1;
              failedFieldIds.push(outcome.fieldId);
            }
          }
          task.synthesis.push({
            step,
            status: synthesis.interrupted ? 'interrupted' : 'completed',
            dryRun,
            outcomes: synthesis.outcomes.map((outcome) => ({
              fieldId: outcome.fieldId,
              kind: outcome.kind,
              detail: standardsDetail(outcome),
            })),
            requests: totals.requests,
            usage: dryRun
              ? null
              : {
                  inputTokens: totals.inputTokens,
                  outputTokens: totals.outputTokens,
                  estimatedCostUsd: totals.estimatedCostUsd,
                  incomplete: totals.incomplete,
                },
            note: dryRun
              ? 'dry run: assignments were built and measured; nothing was launched or written'
              : 'adopted through adoptLandUseResult inside the step; the step reports no usage totals, so these are summed from its per-field outcomes',
            error: null,
          });
          emit('synthesis-completed', taskId, {
            step,
            outcomes: synthesis.outcomes.map((outcome) => `${outcome.fieldId}:${outcome.kind}`),
          });
        } catch (error) {
          if (isInterrupt(error)) throw error;
          failures += 1;
          task.synthesis.push(failedSynthesis(step, dryRun, error));
          emit('synthesis-failed', taskId, { step, error: describe(error) });
        }
      }
      save();
    }

    // Findings, coverage, result.
    checkInterrupt();
    const state = readEvidenceStore(ws, taskId);
    const ruled = decideFindings(state, requested, {
      exclude: {
        evidenceIds: lawEvidenceIds,
        reason: 'only PB-029 quotations; interpreting them is PB-032/PB-033 work',
      },
    });
    const ruledIds = new Set(ruled.decisions.map((decision) => decision.finding.fieldId));
    const readAdopted: PacketValueReader = (fieldId, packet) =>
      readFieldReading(fieldId, packet.value, zoningDistricts[0]);
    const adopted = decideAdoptedPackets(
      state,
      requested.filter((fieldId) => !ruledIds.has(fieldId)),
      readAdopted,
    );
    const order = new Map(requested.map((fieldId, index) => [fieldId, index]));
    const decisions = [...ruled.decisions, ...adopted.decisions].sort(
      (a, b) => order.get(a.finding.fieldId)! - order.get(b.finding.fieldId)!,
    );
    const adoptedIds = new Set(adopted.decisions.map((decision) => decision.finding.fieldId));
    const adoptedRefusals = new Map(adopted.skipped.map((entry) => [entry.fieldId, entry.reason]));
    const skipped = ruled.skipped.filter((entry) => !adoptedIds.has(entry.fieldId));
    const decided = new Map(decisions.map((decision) => [decision.finding.fieldId, decision]));
    const skippedReasons = new Map(skipped.map((entry) => [entry.fieldId, entry.reason]));
    task.fields = requested.map((fieldId): FieldOutcome => {
      const cards = [...(producers.get(fieldId) ?? [])];
      const synthesis = synthesisByField.get(fieldId);
      const decision = decided.get(fieldId);
      if (decision !== undefined) {
        return {
          fieldId,
          outcome: decision.finding.status === 'conflicting' ? 'conflicting' : 'evidenced',
          producers: cards,
          synthesis: synthesis ? `${synthesis.step} ${synthesis.kind}` : null,
          reason: decision.rationale,
        };
      }
      const ruleReason = skippedReasons.get(fieldId) ?? 'no decision';
      const parts: string[] = [];
      if (cards.length === 0) {
        const domain = getField(fieldId)?.domain ?? '';
        const note =
          domain === 'services'
            ? 'this case has no PB-027 services resolver, so PB-034 physical-services synthesis cannot run'
            : config.fieldNotes[fieldId];
        parts.push(
          note !== undefined
            ? `no producing stage or resolver: ${note}`
            : 'no producing stage or resolver proposed evidence for this field in this case',
        );
        parts.push(...(fieldNotes.get(fieldId) ?? []));
        const serving = STAGE_DOMAINS.get(domain) ?? [];
        parts.push(
          ...stageNotes.filter((entry) => serving.includes(entry.card)).map((e) => e.text),
        );
      } else {
        parts.push(ruleReason);
      }
      if (synthesis !== undefined) {
        parts.push(`${synthesis.step} ${synthesis.kind}: ${synthesis.detail}`);
        if (synthesis.kind === 'adopted') {
          parts.push(
            `the adopted packet is in the store but did not become a finding: ${adoptedRefusals.get(fieldId) ?? 'no rule decided it'}`,
          );
          limitations.add(
            'Some adopted synthesis packets did not become findings; each such field gives the reason.',
          );
        }
      }
      return {
        fieldId,
        outcome: 'remaining',
        producers: cards,
        synthesis: synthesis ? `${synthesis.step} ${synthesis.kind}` : null,
        reason: parts.join(' | '),
      };
    });

    const prepared =
      decisions.length > 0
        ? prepareEvidenceOutput(ws, taskId, { patchId: 'evaluation-run', decisions })
        : { dossierPatches: [], supportingPaths: [] as string[] };
    const coverageInit = initializeFieldCoverage(ws);
    if (!coverageInit.ok) {
      throw new Error(`coverage initialization failed: ${JSON.stringify(coverageInit.errors)}`);
    }
    let coverage = coverageInit.coverage;
    for (const { finding } of decisions) {
      coverage = transitionField(coverage, finding.fieldId, 'assigned');
      coverage = transitionField(coverage, finding.fieldId, 'attempted');
      coverage = transitionField(coverage, finding.fieldId, 'completed', finding.status);
    }
    saveFieldCoverage(ws, markUnfinishedRemaining(coverage));

    const count = (status: string) =>
      decisions.filter((decision) => decision.finding.status === status).length;
    const summary =
      `Evaluation run over case ${loaded.caseId}: ${requested.length} field(s) requested, ` +
      `${count('evidenced')} evidenced, ${count('conflicting')} conflicting, ` +
      `${skipped.length} remaining. Values come from saved public sources read offline by the ` +
      `case resolvers; synthesis ran in ${dryRun ? 'dry-run mode (planned only)' : 'live mode'}.`;
    const saved = saveResearchResult(ws, {
      taskId,
      summary,
      dossierPatches: prepared.dossierPatches,
      supportingPaths: [
        ...new Set([...prepared.supportingPaths, ...stageArtifacts, extracted.relativePath]),
      ],
    });
    const output = readResearchResult(ws, taskId, saved.relativePath);
    task.resultPath = saved.relativePath;
    task.attemptedFieldIds = output.attemptedFieldIds;
    task.remainingFieldIds = output.remainingFieldIds;
    save();

    // PB-038 claim verification. The semantic-support reviewer is an explicit
    // live-mode injection (PB-049); without it, nothing is verified, and the
    // record says so. A dry run never carries a reviewer, so dry-run records
    // keep the exact reviewer-less note below.
    checkInterrupt();
    const supportReviewer = reviewerInLive();
    const spendingBefore = reviewerSpending(supportReviewer);
    // An adopted reading's evidence is a quotation; the typed reading is what
    // the claim asserts, so verification checks and reviews that value.
    const typedValueMappings = adopted.decisions.flatMap((decision) => decision.valueMappings);
    const recordReader = options.resolvers.savedRecords?.(context);
    // PB-057: the density PB-033 computes is re-run by the same rule, from
    // inputs confirmed in the store, instead of being read as a quotation.
    const rederiver = deterministicDensityRederiver();
    const verification = verifyTaskClaims(ws, {
      taskId,
      extractionPath: extracted.relativePath,
      verifiedOn: runDate,
      ...(typedValueMappings.length > 0 ? { typedValueMappings } : {}),
      ...(options.diagnostics !== undefined ? { diagnostics: options.diagnostics } : {}),
      ...(options.diagnostics !== undefined ? { runId } : {}),
      ...(supportReviewer !== undefined ? { reviewer: supportReviewer } : {}),
      ...(recordReader !== undefined ? { recordReader } : {}),
      rederiver,
    });
    const spendingAfter = reviewerSpending(supportReviewer);
    if (spendingBefore !== null && spendingAfter !== null) {
      usage.requests += spendingAfter.requests - spendingBefore.requests;
      usage.inputTokens += spendingAfter.inputTokens - spendingBefore.inputTokens;
      usage.outputTokens += spendingAfter.outputTokens - spendingBefore.outputTokens;
      usage.estimatedCostUsd =
        Math.round(
          (usage.estimatedCostUsd +
            spendingAfter.estimatedCostUsd -
            spendingBefore.estimatedCostUsd) *
            1e6,
        ) / 1e6;
      usage.incomplete ||= spendingAfter.incomplete;
    } else if (supportReviewer !== undefined && spendingBefore === null) {
      // Scope 4: reviewer was used but does not expose its spending counter.
      limitations.add(
        'Support reviewer requests are not included in modelRequests: the reviewer does not expose a ' +
          'spending counter. PB-051 would need to add a public spending property to PassageSupportReviewer.',
      );
    }
    // PB-051: a review call that failed left its one claim unverifiable and
    // the record was still written. Each such call counts as a failure, and
    // the note and limitations say how many there were and why.
    const reviewFailures =
      verification.reviewFailures.length > 0
        ? describeSupportReviewFailures(verification.reviewFailures)
        : null;
    if (reviewFailures !== null) {
      failures += verification.reviewFailures.reduce((sum, entry) => sum + entry.count, 0);
      limitations.add(`Task ${taskId}: ${reviewFailures}`);
    }
    task.verificationPath = verification.recordRelativePath;
    task.verification = {
      recordPath: verification.recordRelativePath,
      verifiedOn: runDate,
      reviewer:
        supportReviewer === undefined
          ? null
          : { name: supportReviewer.name, version: supportReviewer.version },
      counts: verification.record.counts,
      note:
        (supportReviewer === undefined
          ? recordReader === undefined
            ? 'no support reviewer was configured, so no claim is verified; verdicts are retrieval, quotation, and form checks only'
            : 'no support reviewer was configured, so no document passage is verified; its verdicts are retrieval, quotation, and form checks only'
          : `support reviewer ${supportReviewer.name} ${supportReviewer.version}: one bounded model call per claim decided the semantic-support question; its name and version hash into the verification identity${reviewFailures === null ? '' : `. ${reviewFailures}`}`) +
        (recordReader === undefined
          ? ''
          : `. Saved-record reader ${recordReader.name} ${recordReader.version} re-derived each lookup value from its hash-checked record; a match is verified without a reviewer`),
    };
    // The run record lists every source captured during the run (PB-064):
    // read now, after the stages, so mid-run captures are included.
    task.capturedSources = existsSync(join(ws, CAPTURED_MANIFEST_PATH))
      ? capturedSourcesForRecord(readCapturedManifest(ws, taskId))
      : [];
    save();
  }

  function failedSynthesis(step: string, dryRun: boolean, error: unknown): SynthesisRecord {
    return {
      step,
      status: 'failed',
      dryRun,
      outcomes: [],
      requests: null,
      usage: null,
      note: null,
      error: describe(error),
    };
  }
}

// ─── Reading a run back ──────────────────────────────────────────────────────

/** Read and validate a saved run record. */
export function readEvaluationRunRecord(runDir: string): EvaluationRunRecord {
  return EvaluationRunRecord.parse(
    JSON.parse(readFileSync(join(runDir, 'run-record.json'), 'utf8')),
  );
}

/**
 * Parse and check a live authorization against the case it must name and,
 * when given, the run date it must carry (PB-053).
 */
/** One authorization recorded as spent in a live-run ledger. */
interface LedgerEntry {
  path: string;
  authorizationId: string;
  caseId: string;
  runId?: string;
  outputRoot: string;
}

/**
 * Read a live-run ledger directory: one JSON file per claimed authorization.
 * A file that does not read is refused, since it may record this one.
 */
function readLedger(ledgerDir: string): LedgerEntry[] {
  if (!existsSync(ledgerDir)) return [];
  return readdirSync(ledgerDir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => {
      const path = join(ledgerDir, name);
      try {
        const entry = JSON.parse(readFileSync(path, 'utf8')) as Partial<LedgerEntry>;
        if (typeof entry.authorizationId !== 'string' || typeof entry.caseId !== 'string') {
          throw new Error('missing fields');
        }
        return {
          path: toPosix(path),
          authorizationId: entry.authorizationId,
          caseId: entry.caseId,
          ...(typeof entry.runId === 'string' ? { runId: entry.runId } : {}),
          outputRoot: String(entry.outputRoot ?? 'an unknown output root'),
        };
      } catch {
        throw new LiveModeRefused(
          `the live-run ledger entry ${toPosix(path)} does not read, so it cannot be shown that this authorization is unused; nothing was run`,
        );
      }
    });
}

export function requireLiveAuthorization(
  caseId: string,
  input: unknown,
  runDate?: string,
): LiveAuthorization {
  const parsed = LiveAuthorization.safeParse(input);
  if (!parsed.success) {
    throw new LiveModeRefused(
      `the authorization does not parse: ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`,
    );
  }
  if (parsed.data.caseId !== caseId) {
    throw new LiveModeRefused(`the authorization is for case ${parsed.data.caseId}, not ${caseId}`);
  }
  if (runDate !== undefined && parsed.data.date !== runDate) {
    throw new LiveModeRefused(
      `the authorization is dated ${parsed.data.date} but the run date is ${runDate}; an authorization approves one run on its own date. Nothing was run`,
    );
  }
  return parsed.data;
}
