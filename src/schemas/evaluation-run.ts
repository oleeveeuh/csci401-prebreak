/**
 * PB-043: the run record one evaluation-case run writes.
 *
 * `evaluation-run-1` describes one run of the engine over one evaluation case
 * (a directory of stakeholder requests plus a sources manifest): what was
 * run, with which code, resolvers, models, and limits, what each task
 * produced, what it cost, and what it could not do. The record names the
 * saved artifacts PB-044's `scoreSavedRun` reads; it never carries findings or
 * reference values itself.
 *
 * Rules the schema enforces:
 *
 * - A metric is either a measured number or `{ value: 'unavailable', reason }`.
 *   Nothing unknown is ever written as 0. A measured number may be marked a
 *   `floor` when the adapter's `incomplete` flag says some launch reported no
 *   usage.
 * - The comparison system is never claimed to have been run: its slot records
 *   that it was not executed and, when a person supplied one, the path and
 *   SHA-256 of the external reference file. Its contents are never read.
 * - The record is written while the run is in progress (`running`), so an
 *   interrupted run leaves a readable partial record.
 *
 * Application-owned schema. It never imports from the harness.
 */
import { z } from 'zod';
import { Id, IsoDate } from './project-input.js';

export const EVALUATION_RUN_FORMAT = 'evaluation-run-1' as const;

const Text = (max: number) => z.string().trim().min(1).max(max);
const Sha256Hex = z.string().regex(/^[a-f0-9]{64}$/, 'must be a lowercase hex sha256');

/** A measured number (optionally a floor), or an explicit unavailability with its reason. */
export const Metric = z.union([
  z.strictObject({
    value: z.number().nonnegative(),
    /** True when the number is known to be a lower bound (some usage went unreported). */
    floor: z.boolean().default(false),
    note: Text(1024).optional(),
  }),
  z.strictObject({
    value: z.literal('unavailable'),
    reason: Text(1024),
  }),
]);
export type Metric = z.infer<typeof Metric>;

export const EVALUATION_RUN_MODES = ['dry-run', 'live'] as const;
export const EvaluationRunMode = z.enum(EVALUATION_RUN_MODES);
export type EvaluationRunMode = z.infer<typeof EvaluationRunMode>;

export const EVALUATION_RUN_STATUSES = [
  'running',
  'completed',
  'failed-partial',
  'interrupted',
] as const;
export const EvaluationRunStatus = z.enum(EVALUATION_RUN_STATUSES);
export type EvaluationRunStatus = z.infer<typeof EvaluationRunStatus>;

/** `<UTC timestamp>-<8 hex>`, e.g. `20261108T213000Z-3fa9c0d1`. */
export const RunId = z.string().regex(/^\d{8}T\d{6}Z-[a-f0-9]{8}$/, 'must be <UTC stamp>-<8 hex>');
export type RunId = z.infer<typeof RunId>;

/** The authorization file a live run requires. Parsed, never written, by the runner. */
export const LiveAuthorization = z.strictObject({
  caseId: Id,
  ceilingUsd: z.number().positive(),
  maxRequests: z.number().int().positive(),
  model: Text(128),
  authorizedBy: Text(256),
  date: IsoDate,
});
export type LiveAuthorization = z.infer<typeof LiveAuthorization>;

export const EngineIdentity = z.strictObject({
  packageName: Text(128),
  packageVersion: Text(64),
  /** `git rev-parse HEAD` as the CLI passed it, or "unknown". */
  gitHead: z.union([z.string().regex(/^[a-f0-9]{7,64}$/), z.literal('unknown')]),
});

export const HarnessIdentity = z.strictObject({
  /** The pinned harness package and its version from package.json. */
  packageName: Text(128),
  packageVersion: Text(64),
});

export const ProviderIdentity = z.strictObject({
  /** The adapter's `info` (name, version, profile), or none in a dry run. */
  adapter: z.strictObject({ name: Text(128), version: Text(64), profile: Text(64) }).nullable(),
  /** Model IDs from the configuration actually used; empty when nothing was launched. */
  models: z.array(Text(128)),
  note: Text(1024),
});

export const ResolverIdentity = z.strictObject({
  /** The card the resolver served. */
  stage: Text(16),
  name: Text(128),
  version: Text(64),
});

export const ToolInventory = z.strictObject({
  resolvers: z.array(ResolverIdentity),
  stagesRun: z.array(Text(64)),
  synthesisStepsRun: z.array(Text(128)),
  findingRules: Text(256),
  verification: Text(256),
});

export const CaseSourceStatus = z.strictObject({
  id: Text(128),
  file: Text(512),
  inGit: z.boolean(),
  status: z.enum(['verified', 'absent']),
  sha256: Sha256Hex,
});

export const RunConfiguration = z.strictObject({
  caseDir: Text(1024),
  /** The date every stage uses for retrievedOn / producedAt / recordedAt / verifiedOn. */
  runDate: IsoDate,
  extraction: z.strictObject({ maxPages: z.number().int().positive() }),
  synthesisLimits: z.strictObject({
    maxElapsedMs: z.number().int().positive(),
    maxOutputTokens: z.number().int().positive().optional(),
  }),
  fallbackZoningDistricts: z.array(Text(64)),
  /** Present in live mode only: the ceiling the BudgetController enforced. */
  budget: z
    .strictObject({
      ceilingUsd: z.number().positive(),
      maxRequests: z.number().int().positive(),
    })
    .nullable(),
  /** SHA-256 of the authorization file in live mode; null in a dry run. */
  authorizationSha256: Sha256Hex.nullable(),
  /** Manifest entries as the case loader saw them. */
  sources: z.array(CaseSourceStatus),
});

export const StageRecord = z.strictObject({
  card: Text(16),
  name: Text(64),
  status: z.enum(['completed', 'failed', 'skipped']),
  resolver: z.strictObject({ name: Text(128), version: Text(64) }).nullable(),
  /** The stage result's kind/status, e.g. "found", "not-found", "unavailable". */
  outcome: Text(64).nullable(),
  artifactPath: Text(512).nullable(),
  /** Evidence items stored, dropped as unrequested, and conflicts in the store afterwards. */
  stored: z.number().int().nonnegative(),
  dropped: z.number().int().nonnegative(),
  conflicts: z.number().int().nonnegative(),
  note: Text(2048).nullable(),
  error: Text(4096).nullable(),
});

export const SynthesisFieldOutcome = z.strictObject({
  fieldId: Id,
  kind: Text(64),
  detail: Text(4096).nullable(),
});

export const SynthesisRecord = z.strictObject({
  step: Text(128),
  /** `interrupted`: the run stopped at one of the step's launches. */
  status: z.enum(['completed', 'failed', 'skipped', 'interrupted']),
  dryRun: z.boolean(),
  outcomes: z.array(SynthesisFieldOutcome),
  /** Launches sent, when the step reports them (a launch refused before sending is not one). */
  requests: z.number().int().nonnegative().nullable(),
  usage: z
    .strictObject({
      inputTokens: z.number().nonnegative(),
      outputTokens: z.number().nonnegative(),
      estimatedCostUsd: z.number().nonnegative(),
      incomplete: z.boolean(),
    })
    .nullable(),
  note: Text(2048).nullable(),
  error: Text(4096).nullable(),
});

export const FIELD_OUTCOMES = ['evidenced', 'conflicting', 'remaining'] as const;

export const FieldOutcome = z.strictObject({
  fieldId: Id,
  outcome: z.enum(FIELD_OUTCOMES),
  /** Cards whose stored evidence bears on the field, in run order. */
  producers: z.array(Text(16)),
  /** The synthesis step's kind for the field, when one ran. */
  synthesis: Text(64).nullable(),
  reason: Text(2048),
});

export const VerificationSummary = z.strictObject({
  recordPath: Text(512),
  verifiedOn: IsoDate,
  reviewer: z.strictObject({ name: Text(128), version: Text(64) }).nullable(),
  counts: z.strictObject({
    subjects: z.number().int().nonnegative(),
    verified: z.number().int().nonnegative(),
    unsupported: z.number().int().nonnegative(),
    contradicted: z.number().int().nonnegative(),
    unverifiable: z.number().int().nonnegative(),
  }),
  note: Text(2048),
});

export const TaskRecord = z.strictObject({
  taskId: Id,
  requestFile: Text(256),
  role: z.enum(['anchor', 'identity']),
  apn: Text(64).nullable(),
  status: z.enum(['pending', 'running', 'completed', 'failed', 'interrupted']),
  /** Relative to the run directory. */
  workspacePath: Text(512).nullable(),
  extraction: z
    .strictObject({
      relativePath: Text(512),
      documents: z.array(z.strictObject({ documentId: Id, status: Text(32) })),
    })
    .nullable(),
  stages: z.array(StageRecord),
  synthesis: z.array(SynthesisRecord),
  fields: z.array(FieldOutcome),
  attemptedFieldIds: z.array(Id),
  remainingFieldIds: z.array(Id),
  /** `output/research-result-<sha256>.json`, relative to the workspace. */
  resultPath: Text(512).nullable(),
  /** `verification/claim-<sha256>.json`, relative to the workspace. */
  verificationPath: Text(512).nullable(),
  verification: VerificationSummary.nullable(),
  /**
   * Sources the task captured during the run (PB-064): URL, retrieval
   * timestamp, and content hash for each, matching the task's run-time
   * manifest. Empty for runs that captured nothing; defaulted so older
   * run records still parse.
   */
  capturedSources: z
    .array(
      z.strictObject({
        documentId: Id,
        // The captured record's final URL may run to 2048 characters
        // (signed or tracking URLs); the listing carries it verbatim.
        url: Text(2048),
        retrievedAt: Text(64),
        sha256: Sha256Hex,
        sizeBytes: z.number().int().positive(),
        // Present (true) only for a document a person supplied by hand
        // (PB-076); omitted for a source the run fetched itself.
        suppliedByHand: z.boolean().optional(),
        // Present (true) only for the workspace copy of a document the
        // research request itself supplied; omitted otherwise.
        suppliedWithRequest: z.boolean().optional(),
      }),
    )
    .default([]),
  error: Text(4096).nullable(),
});

export const RunMetrics = z.strictObject({
  wallTimeMs: Metric,
  modelRequests: Metric,
  inputTokens: Metric,
  outputTokens: Metric,
  estimatedCostUsd: Metric,
  retries: Metric,
  failures: Metric,
  /**
   * Field IDs whose per-field synthesis launch failed (kind: 'failed' in PB-032/PB-033 outcomes).
   * Empty when no per-field launch failed; populated with duplicates when the same field
   * fails across multiple tasks.  Absent in older run records (defaults to []).
   */
  failedFieldIds: z.array(Id).default([]),
  /** What the PB-014 BudgetController recorded (measured usage, or reservations when unreported). */
  budgetRecordedCostUsd: Metric,
});

export const ComparisonRecord = z.strictObject({
  /** Always `not-executed`: the comparison system's report is its output; it cannot be run here. */
  status: z.literal('not-executed'),
  note: Text(2048),
  reference: z.union([
    z.literal('not supplied'),
    z.strictObject({
      path: Text(1024),
      sha256: Sha256Hex,
      /** The engine never opens the file beyond hashing it. */
      contentsRead: z.literal(false),
    }),
  ]),
});

export const AssemblageEntry = z.strictObject({
  taskId: Id,
  role: z.enum(['anchor', 'identity']),
  apn: Text(64).nullable(),
  requestFile: Text(256),
  workspacePath: Text(512).nullable(),
});

export const EvaluationRunRecord = z
  .strictObject({
    formatVersion: z.literal(EVALUATION_RUN_FORMAT),
    caseId: Id,
    runId: RunId,
    mode: EvaluationRunMode,
    status: EvaluationRunStatus,
    /** Wall-clock stamps from the CLI's clock; the workspaces use `configuration.runDate` only. */
    startedAt: IsoDate,
    finishedAt: IsoDate.nullable(),
    priorRunIds: z.array(RunId),
    engine: EngineIdentity,
    harness: HarnessIdentity,
    provider: ProviderIdentity,
    tools: ToolInventory,
    configuration: RunConfiguration,
    tasks: z.array(TaskRecord),
    metrics: RunMetrics,
    limitations: z.array(Text(2048)),
    comparison: ComparisonRecord,
    /** Paths of the run's own files, relative to the run directory. */
    artifacts: z.strictObject({
      events: Text(256),
      assemblage: Text(256),
      liveAttempt: Text(256).nullable(),
      liveReceipt: Text(256).nullable(),
    }),
    error: Text(4096).nullable(),
  })
  .superRefine((record, ctx) => {
    const ids = new Set<string>();
    record.tasks.forEach((task, index) => {
      if (ids.has(task.taskId))
        ctx.addIssue({
          code: 'custom',
          path: ['tasks', index, 'taskId'],
          message: 'task appears twice',
        });
      ids.add(task.taskId);
    });
    if (record.status === 'completed' && record.tasks.some((task) => task.status !== 'completed'))
      ctx.addIssue({
        code: 'custom',
        path: ['status'],
        message: 'a completed run has only completed tasks',
      });
    if (record.status !== 'running' && record.finishedAt === null)
      ctx.addIssue({
        code: 'custom',
        path: ['finishedAt'],
        message: 'a finished run carries finishedAt',
      });
    if (record.mode === 'dry-run' && record.configuration.authorizationSha256 !== null)
      ctx.addIssue({
        code: 'custom',
        path: ['configuration', 'authorizationSha256'],
        message: 'a dry run carries no authorization',
      });
  });
export type EvaluationRunRecord = z.infer<typeof EvaluationRunRecord>;

export function parseEvaluationRunRecord(input: unknown): EvaluationRunRecord {
  return EvaluationRunRecord.parse(input);
}

/** `evaluation-assemblage-1`: the tasks of one run and their roles on the site. */
export const AssemblageManifest = z.strictObject({
  formatVersion: z.literal('evaluation-assemblage-1'),
  caseId: Id,
  runId: RunId,
  /** How the anchor was chosen, for the reader. */
  anchorRule: Text(512),
  tasks: z.array(AssemblageEntry).min(1),
});
export type AssemblageManifest = z.infer<typeof AssemblageManifest>;

/** One line of events.jsonl. */
export const RunEvent = z.strictObject({
  at: IsoDate,
  runId: RunId,
  event: z.enum([
    'run-started',
    'case-loaded',
    'task-started',
    'extraction-completed',
    'stage-completed',
    'stage-failed',
    'synthesis-completed',
    'synthesis-failed',
    'task-completed',
    'task-failed',
    'run-completed',
    'run-interrupted',
  ]),
  taskId: Id.nullable(),
  detail: z.record(z.string(), z.json()),
});
export type RunEvent = z.infer<typeof RunEvent>;

export type StageRecord = z.infer<typeof StageRecord>;
export type SynthesisFieldOutcome = z.infer<typeof SynthesisFieldOutcome>;
export type SynthesisRecord = z.infer<typeof SynthesisRecord>;
export type FieldOutcome = z.infer<typeof FieldOutcome>;
export type VerificationSummary = z.infer<typeof VerificationSummary>;
export type TaskRecord = z.infer<typeof TaskRecord>;
export type RunMetrics = z.infer<typeof RunMetrics>;
export type ComparisonRecord = z.infer<typeof ComparisonRecord>;
