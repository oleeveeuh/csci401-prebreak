/**
 * PB-011: requested-field coverage for a PB-010 stakeholder workspace.
 *
 * Only the fields in requestedFieldIds get a coverage record; the full catalog
 * is kept for validation and for each record's domain and value kind.
 *
 * coverage/field-coverage.json is the source of truth for where each requested
 * field stands. PB-010's plan/research-state.json lists are the snapshot taken
 * at initialization and are not updated here.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createRequestedFieldLookup,
  fieldCatalog,
  FindingStatus,
  requestedFieldLookup,
  type FieldCatalog,
  type RequestedFieldLookup,
} from '../schemas/field-catalog.js';
import {
  parseResearchRequest,
  type ResearchRequest,
  type StructuredIssue,
} from '../schemas/research-request.js';
import {
  FieldCoverage,
  type CoverageState,
  type FieldCoverageRecord,
} from '../schemas/field-coverage.js';
import { inspectStakeholderWorkspace } from './stakeholder-workspace.js';

export const FIELD_COVERAGE_FILE = 'coverage/field-coverage.json';

/**
 * Moves allowed within one run. completed and remaining are final for that run
 * only: reopening remaining fields when an interrupted run resumes (PB-018) is
 * an explicit step at the start of the new run, not a move inside a run.
 */
export const COVERAGE_TRANSITIONS: Readonly<Record<CoverageState, readonly CoverageState[]>> = {
  pending: ['assigned', 'remaining'],
  assigned: ['pending', 'attempted', 'remaining'],
  attempted: ['assigned', 'completed', 'remaining'],
  completed: [],
  remaining: [],
};

const UNFINISHED_STATES: ReadonlySet<CoverageState> = new Set(['pending', 'assigned', 'attempted']);

export type FieldCoverageErrorCode = 'unknown-field' | 'invalid-transition' | 'invalid-coverage';

/** Thrown for a coverage change or file that would break a coverage rule. */
export class FieldCoverageError extends Error {
  constructor(
    message: string,
    readonly code: FieldCoverageErrorCode,
  ) {
    super(message);
    this.name = 'FieldCoverageError';
  }
}

/**
 * One pending record per requested field, in request order. Unrequested
 * catalog fields get no record, so nothing schedules them.
 */
export function createFieldCoverage(
  request: ResearchRequest,
  catalog: FieldCatalog = fieldCatalog,
): FieldCoverage {
  const fields = new Map(catalog.fields.map((field) => [field.id, field]));
  // Noted only; an existing finding never completes a field (see FieldCoverageRecord).
  const existing = new Map<string, FindingStatus>();
  for (const finding of request.existingFindings) {
    if (!existing.has(finding.fieldId)) existing.set(finding.fieldId, finding.status);
  }
  const records = request.requestedFieldIds.map((fieldId): FieldCoverageRecord => {
    const field = fields.get(fieldId);
    if (field === undefined) {
      throw new FieldCoverageError(
        `requested field ${fieldId} is not in catalog ${catalog.id} version ${catalog.version}`,
        'unknown-field',
      );
    }
    const existingStatus = existing.get(fieldId);
    return {
      fieldId,
      domain: field.domain,
      valueKind: field.valueKind,
      state: 'pending',
      ...(existingStatus !== undefined ? { existingFindingStatus: existingStatus } : {}),
    };
  });
  return FieldCoverage.parse({
    coverageVersion: 1,
    taskId: request.taskId,
    catalog: { id: catalog.id, version: catalog.version },
    records,
  });
}

/**
 * Move one field to a new state, returning new coverage; the input is not
 * changed. Completing a field requires the finished finding's status.
 * @throws FieldCoverageError for an untracked field or a move that isn't allowed.
 */
export function transitionField(
  coverage: FieldCoverage,
  fieldId: string,
  to: CoverageState,
  findingStatus?: FindingStatus,
): FieldCoverage {
  const current = coverage.records.find((record) => record.fieldId === fieldId);
  if (current === undefined) {
    throw new FieldCoverageError(
      `field ${fieldId} has no coverage record; only requested fields are tracked`,
      'unknown-field',
    );
  }
  if (!COVERAGE_TRANSITIONS[current.state].includes(to)) {
    throw new FieldCoverageError(
      `field ${fieldId} cannot move from ${current.state} to ${to}`,
      'invalid-transition',
    );
  }
  if (to === 'completed') {
    if (!FindingStatus.safeParse(findingStatus).success) {
      throw new FieldCoverageError(
        `completing field ${fieldId} needs a finding status, got ${String(findingStatus)}`,
        'invalid-transition',
      );
    }
  } else if (findingStatus !== undefined) {
    throw new FieldCoverageError(
      `field ${fieldId} moving to ${to} must not carry a finding status`,
      'invalid-transition',
    );
  }
  const next: FieldCoverageRecord = {
    ...current,
    state: to,
    ...(findingStatus !== undefined ? { findingStatus } : {}),
  };
  return {
    ...coverage,
    records: coverage.records.map((record) => (record === current ? next : record)),
  };
}

/** When a run stops (e.g. its budget runs out), every unfinished field becomes remaining. */
export function markUnfinishedRemaining(coverage: FieldCoverage): FieldCoverage {
  return {
    ...coverage,
    records: coverage.records.map((record) =>
      UNFINISHED_STATES.has(record.state) ? { ...record, state: 'remaining' } : record,
    ),
  };
}

/**
 * The output's field lists. Only completed fields count as attempted: the
 * sponsor's attemptedFieldIds are fields with a finding, so an internally
 * "attempted" field without one is still remaining.
 */
export function coverageFieldLists(coverage: FieldCoverage): {
  attemptedFieldIds: string[];
  remainingFieldIds: string[];
} {
  const attemptedFieldIds: string[] = [];
  const remainingFieldIds: string[] = [];
  for (const record of coverage.records) {
    (record.state === 'completed' ? attemptedFieldIds : remainingFieldIds).push(record.fieldId);
  }
  return { attemptedFieldIds, remainingFieldIds };
}

export interface FieldCoverageOptions {
  /** Catalog for domains, value kinds, and validation; PB-005's bundled catalog by default. */
  catalog?: FieldCatalog;
}

export type FieldCoverageInitResult =
  | { ok: true; coveragePath: string; coverage: FieldCoverage }
  | {
      ok: false;
      errors: ReadonlyArray<
        StructuredIssue & { code: 'invalid-workspace' | 'exists' | 'write-failed' }
      >;
    };

function resolveCatalog(options: FieldCoverageOptions): {
  catalog: FieldCatalog;
  lookup: RequestedFieldLookup;
} {
  const catalog = options.catalog ?? fieldCatalog;
  return {
    catalog,
    lookup: catalog === fieldCatalog ? requestedFieldLookup : createRequestedFieldLookup(catalog),
  };
}

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));
const toJson = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
const describeCause = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

/**
 * Create coverage/field-coverage.json in an initialized PB-010 workspace, from
 * the request saved there. Never overwrites: a second call reports `exists`.
 * Like PB-010, returns a structured result instead of throwing.
 */
export function initializeFieldCoverage(
  workspacePath: string,
  options: FieldCoverageOptions = {},
): FieldCoverageInitResult {
  const { catalog, lookup } = resolveCatalog(options);
  const fail = (
    code: 'invalid-workspace' | 'exists' | 'write-failed',
    message: string,
  ): FieldCoverageInitResult => ({
    ok: false,
    errors: [{ path: ['workspacePath'], message, code }],
  });

  // PB-010's inspector checks the files, the saved request, and catalog drift.
  const inspection = inspectStakeholderWorkspace(workspacePath, lookup);
  if (!inspection.valid) {
    const problems = [...inspection.missing.map((file) => `missing ${file}`), ...inspection.errors];
    return fail('invalid-workspace', `not a valid stakeholder workspace: ${problems.join('; ')}`);
  }

  let coverage: FieldCoverage;
  try {
    const request = parseResearchRequest(
      readJson(join(workspacePath, 'inputs', 'research-request.json')),
      lookup,
    );
    coverage = createFieldCoverage(request, catalog);
  } catch (cause) {
    return fail('invalid-workspace', `cannot build coverage: ${describeCause(cause)}`);
  }

  const coveragePath = join(workspacePath, FIELD_COVERAGE_FILE);
  try {
    // Exclusive create: refuses an existing file, including a concurrent initializer's.
    writeFileSync(coveragePath, toJson(coverage), { flag: 'wx' });
  } catch (cause) {
    const exists = (cause as NodeJS.ErrnoException).code === 'EEXIST';
    return fail(
      exists ? 'exists' : 'write-failed',
      exists
        ? `${FIELD_COVERAGE_FILE} already exists; coverage is never overwritten on initialization`
        : `cannot write ${FIELD_COVERAGE_FILE}: ${describeCause(cause)}`,
    );
  }
  return { ok: true, coveragePath, coverage };
}

/** Problems with coverage relative to its workspace's saved request and the catalog. */
function coverageIssues(
  coverage: FieldCoverage,
  workspacePath: string,
  catalog: FieldCatalog,
  lookup: RequestedFieldLookup,
): string[] {
  let request: ResearchRequest;
  try {
    request = parseResearchRequest(
      readJson(join(workspacePath, 'inputs', 'research-request.json')),
      lookup,
    );
  } catch (cause) {
    return [`cannot read the workspace's saved request: ${describeCause(cause)}`];
  }
  const issues: string[] = [];
  if (coverage.taskId !== request.taskId) {
    issues.push(`coverage is for task ${coverage.taskId}, the workspace for ${request.taskId}`);
  }
  if (coverage.catalog.id !== catalog.id || coverage.catalog.version !== catalog.version) {
    issues.push(
      `coverage uses catalog ${coverage.catalog.id} version ${coverage.catalog.version}, ` +
        `not ${catalog.id} version ${catalog.version}`,
    );
  }
  const recordIds = coverage.records.map((record) => record.fieldId);
  if (
    recordIds.length !== request.requestedFieldIds.length ||
    recordIds.some((fieldId, index) => fieldId !== request.requestedFieldIds[index])
  ) {
    issues.push('coverage records do not match requestedFieldIds one-for-one, in order');
  }
  const fields = new Map(catalog.fields.map((field) => [field.id, field]));
  for (const record of coverage.records) {
    const field = fields.get(record.fieldId);
    if (field === undefined) {
      issues.push(`field ${record.fieldId} is not in the catalog`);
    } else if (field.domain !== record.domain || field.valueKind !== record.valueKind) {
      issues.push(
        `field ${record.fieldId} has a domain or value kind that differs from the catalog`,
      );
    }
  }
  return issues;
}

function parseCoverage(
  input: unknown,
  workspacePath: string,
  catalog: FieldCatalog,
  lookup: RequestedFieldLookup,
): FieldCoverage {
  const parsed = FieldCoverage.safeParse(input);
  const issues = parsed.success
    ? coverageIssues(parsed.data, workspacePath, catalog, lookup)
    : parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`);
  if (!parsed.success || issues.length > 0) {
    throw new FieldCoverageError(
      `invalid field coverage: ${issues.join('; ')}`,
      'invalid-coverage',
    );
  }
  return parsed.data;
}

/**
 * Read and check a workspace's coverage against its saved request and the catalog.
 * @throws FieldCoverageError (code 'invalid-coverage') when missing, malformed, or inconsistent.
 */
export function readFieldCoverage(
  workspacePath: string,
  options: FieldCoverageOptions = {},
): FieldCoverage {
  const { catalog, lookup } = resolveCatalog(options);
  let raw: unknown;
  try {
    raw = readJson(join(workspacePath, FIELD_COVERAGE_FILE));
  } catch (cause) {
    throw new FieldCoverageError(
      `cannot read ${FIELD_COVERAGE_FILE}: ${describeCause(cause)}`,
      'invalid-coverage',
    );
  }
  return parseCoverage(raw, workspacePath, catalog, lookup);
}

/**
 * Replace a workspace's saved coverage atomically. The file must already exist
 * (see initializeFieldCoverage), and a field already completed or remaining in
 * the saved file must stay that way: those states are final within a run.
 * @throws FieldCoverageError (code 'invalid-coverage').
 */
export function saveFieldCoverage(
  workspacePath: string,
  coverage: FieldCoverage,
  options: FieldCoverageOptions = {},
): void {
  const { catalog, lookup } = resolveCatalog(options);
  const coveragePath = join(workspacePath, FIELD_COVERAGE_FILE);
  if (!existsSync(coveragePath)) {
    throw new FieldCoverageError(
      `${FIELD_COVERAGE_FILE} does not exist; initialize coverage first`,
      'invalid-coverage',
    );
  }
  const next = parseCoverage(coverage, workspacePath, catalog, lookup);
  const saved = readFieldCoverage(workspacePath, options);
  const reopened = saved.records.filter((record, index) => {
    const after = next.records[index]!;
    return (
      COVERAGE_TRANSITIONS[record.state].length === 0 &&
      (after.state !== record.state || after.findingStatus !== record.findingStatus)
    );
  });
  if (reopened.length > 0) {
    throw new FieldCoverageError(
      `fields already final in this run cannot change: ${reopened.map((r) => r.fieldId).join(', ')}`,
      'invalid-coverage',
    );
  }
  const tmp = `${coveragePath}.tmp`;
  writeFileSync(tmp, toJson(next), { flag: 'w' });
  renameSync(tmp, coveragePath);
}

/**
 * Reopen final fields to `pending` for another attempt, changing no other
 * field. This is the explicit step "Final within one run only" in
 * docs/field-coverage.md describes: `completed` and `remaining` stay final for
 * ordinary moves and saves, and only this function reopens them. A reopened
 * field loses its finding status; its existing-finding note is kept.
 *
 * NOTE (PB-018, added by Rishi; module owner Jin, PB-011): this is the only
 * change to this module for PB-018. COVERAGE_TRANSITIONS and
 * saveFieldCoverage are unchanged.
 *
 * @throws FieldCoverageError ('unknown-field', or 'invalid-transition' for a
 *   field that is not completed or remaining).
 */
export function reopenFields(
  workspacePath: string,
  fieldIds: readonly string[],
  options: FieldCoverageOptions = {},
): FieldCoverage {
  const { catalog, lookup } = resolveCatalog(options);
  const saved = readFieldCoverage(workspacePath, options);
  const wanted = new Set(fieldIds);
  for (const fieldId of wanted) {
    const record = saved.records.find((candidate) => candidate.fieldId === fieldId);
    if (record === undefined) {
      throw new FieldCoverageError(`field ${fieldId} is not in this coverage`, 'unknown-field');
    }
    if (COVERAGE_TRANSITIONS[record.state].length !== 0) {
      throw new FieldCoverageError(
        `field ${fieldId} is ${record.state}; only completed or remaining fields can be reopened`,
        'invalid-transition',
      );
    }
  }
  const next = parseCoverage(
    {
      ...saved,
      records: saved.records.map((record) => {
        if (!wanted.has(record.fieldId)) return record;
        const { findingStatus: _dropped, ...rest } = record;
        return { ...rest, state: 'pending' as const };
      }),
    },
    workspacePath,
    catalog,
    lookup,
  );
  const coveragePath = join(workspacePath, FIELD_COVERAGE_FILE);
  const tmp = `${coveragePath}.tmp`;
  writeFileSync(tmp, toJson(next), { flag: 'w' });
  renameSync(tmp, coveragePath);
  return next;
}
