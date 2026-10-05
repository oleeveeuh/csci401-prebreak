/**
 * PB-010: initializes a durable task-scoped research workspace for a
 * stakeholder research task, from a PB-008-validated research request and the
 * PB-009 internal document manifest.
 *
 * Initialization and integrity inspection only: nothing here implements
 * resume, executes research, gathers sources, or delegates to agents. A saved
 * workspace is not a resumable research engine.
 *
 * Safety reuses the existing workspace rules: task identity is hashed into a
 * portable directory segment (researchWorkspaceDirectory), every file name is
 * a literal from the layout below — no input value, task ID, or manifest path
 * is ever used as a filesystem path — and the directory is reserved with a
 * non-recursive mkdir that refuses existing directories, files, and symlinks.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import {
  parseResearchRequest,
  ResearchResolvedSiteContext,
  validateResearchRequest,
  zodIssuesToErrors,
  type ResearchRequest,
  type StructuredIssue,
} from '../schemas/research-request.js';
import { DocumentManifest } from '../schemas/document-manifest.js';
import { requestedFieldLookup, type RequestedFieldLookup } from '../schemas/field-catalog.js';
import {
  checkSnapshot,
  EXISTING_FINDINGS_HANDLING,
  FieldLookupSnapshot,
  researchWorkspaceDirectory,
} from './research-workspace.js';

/**
 * Workspace format marker for migration detection. Deliberately different
 * from research-engine-1: this layout persists the document manifest and the
 * verification/research scaffolds, so an older workspace must never be read
 * as this format or the reverse.
 */
export const STAKEHOLDER_WORKSPACE_FORMAT = 'stakeholder-research-1';

export const REQUIRED_STAKEHOLDER_WORKSPACE_FILES = [
  'workspace.json',
  'inputs/research-request.json',
  'inputs/document-manifest.json',
  'inputs/resolved-site-context.json',
  'coverage/field-lookup.json',
  'plan/research-state.json',
  'plan/notes.json',
  'plan/open-questions.json',
  'plan/candidate-sources.json',
] as const;

/** Directories later research phases work in; verification is new in this format. */
export const STAKEHOLDER_WORKSPACE_DIRECTORIES = [
  'inputs',
  'coverage',
  'plan',
  'evidence',
  'research',
  'verification',
  'output',
] as const;

/** Machine-readable causes for structured failures. */
export type StakeholderWorkspaceIssueCode =
  'invalid-input' | 'invalid-path' | 'exists' | 'write-failed';

export type StakeholderWorkspaceIssue = StructuredIssue & {
  /** Present when the shape alone does not tell the caller what to do. */
  code?: StakeholderWorkspaceIssueCode;
};

export type StakeholderWorkspaceResult =
  | {
      ok: true;
      workspacePath: string;
      taskId: string;
      formatVersion: typeof STAKEHOLDER_WORKSPACE_FORMAT;
      createdAt: string;
      /** Every persisted file, sorted; the stable list a future inspector checks. */
      files: string[];
    }
  | { ok: false; errors: ReadonlyArray<StakeholderWorkspaceIssue> };

export interface StakeholderWorkspaceOptions {
  /** Injectable clock for deterministic tests; defaults to the current time. */
  now?: () => Date;
  /** Catalog the request is validated against; PB-005's bundled lookup by default. */
  catalog?: RequestedFieldLookup;
}

const describe = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

/**
 * Initialize the workspace. All validation happens before any filesystem
 * write: an invalid request, manifest, task pairing, or root leaves the root
 * directory untouched, exactly like research-request intake.
 */
export function initializeStakeholderWorkspace(
  request: unknown,
  manifest: unknown,
  workspaceRoot: string,
  options: StakeholderWorkspaceOptions = {},
): StakeholderWorkspaceResult {
  const catalog = options.catalog ?? requestedFieldLookup;

  // 1. The request, with catalog membership (the stronger PB-008 validation).
  const validatedRequest = validateResearchRequest(request, catalog);
  if (!validatedRequest.ok) {
    return {
      ok: false,
      errors: validatedRequest.errors.map((issue) => ({
        ...issue,
        code: 'invalid-input' as const,
      })),
    };
  }
  const validRequest: ResearchRequest = validatedRequest.request;

  // 2. The manifest, exactly as PB-009 produced it.
  const validatedManifest = DocumentManifest.safeParse(manifest);
  if (!validatedManifest.success) {
    return {
      ok: false,
      errors: zodIssuesToErrors(validatedManifest.error).map((issue) => ({
        ...issue,
        code: 'invalid-input' as const,
      })),
    };
  }
  const validManifest: DocumentManifest = validatedManifest.data;

  // 3. The two inputs must describe the same task; a manifest from another
  // task must never seed this workspace.
  if (validManifest.taskId !== validRequest.taskId) {
    return {
      ok: false,
      errors: [
        {
          path: ['manifest', 'taskId'],
          message: `manifest describes task ${validManifest.taskId}, request describes task ${validRequest.taskId}`,
          code: 'invalid-input',
        },
      ],
    };
  }

  // 4. The same root rule as every workspace initializer: absolute, no .. segments.
  if (!isAbsolute(workspaceRoot) || workspaceRoot.split(/[\\/]/).includes('..')) {
    return {
      ok: false,
      errors: [
        {
          path: ['workspaceRoot'],
          message: 'workspace root must be absolute and contain no .. segments',
          code: 'invalid-path',
        },
      ],
    };
  }

  // 5. Snapshot the lookup and self-check it: a malformed catalog cannot
  // produce a half-written workspace.
  const lookupSnapshot = FieldLookupSnapshot.parse({
    version: catalog.catalogVersion,
    id: catalog.catalogId,
    fieldCount: catalog.fieldIds.size,
    fields: Array.from(catalog.fieldIds, (id) => ({ id })),
  });

  const workspacePath = join(
    resolve(workspaceRoot),
    researchWorkspaceDirectory(validRequest.taskId),
  );
  const createdAt = (options.now ?? (() => new Date()))().toISOString();

  // The request is persisted exactly as supplied: PB-004's finding schema
  // trims text when validating, but the workspace is the audit trail, not the
  // normalized form. Validation gates; storage preserves.
  const persistedRequest = request;
  const files: Record<string, unknown> = {
    'inputs/research-request.json': persistedRequest,
    'inputs/document-manifest.json': validManifest,
    'inputs/resolved-site-context.json': ResearchResolvedSiteContext.parse({
      taskId: validRequest.taskId,
    }),
    // Membership snapshot of PB-005: catalog identity, version, and valid IDs,
    // so a later phase can detect catalog drift against the loaded catalog.
    'coverage/field-lookup.json': lookupSnapshot,
    'plan/research-state.json': {
      taskId: validRequest.taskId,
      status: 'initialized',
      requestedFieldIds: validRequest.requestedFieldIds,
      attemptedFieldIds: [],
      remainingFieldIds: validRequest.requestedFieldIds,
      existingFindingsHandling: EXISTING_FINDINGS_HANDLING,
    },
    // Planning-phase scaffolds: created empty, filled by later work.
    'plan/notes.json': { taskId: validRequest.taskId, notes: [] },
    'plan/open-questions.json': { taskId: validRequest.taskId, questions: [] },
    'plan/candidate-sources.json': { taskId: validRequest.taskId, sources: [] },
    // Written last: an incomplete write never receives a ready workspace marker.
    'workspace.json': {
      formatVersion: STAKEHOLDER_WORKSPACE_FORMAT,
      taskId: validRequest.taskId,
      createdAt,
    },
  };

  try {
    mkdirSync(resolve(workspaceRoot), { recursive: true });
  } catch (cause) {
    // A root that cannot be created (a file in the path, permissions) is a
    // structured failure like every other filesystem condition.
    return {
      ok: false,
      errors: [
        {
          path: ['workspaceRoot'],
          message: `cannot create the workspace root: ${describe(cause)}`,
          code: 'write-failed',
        },
      ],
    };
  }
  try {
    // Non-recursive reservation refuses existing directories, files, and
    // symlinks, including simultaneous initialization of the same task.
    // There is no silent overwrite and no automatic resume.
    mkdirSync(workspacePath);
  } catch (cause) {
    const exists = (cause as NodeJS.ErrnoException).code === 'EEXIST';
    return {
      ok: false,
      errors: [
        {
          path: ['workspaceRoot'],
          message: exists
            ? `workspace ${workspacePath} already exists; refusing to overwrite (resume is not implemented)`
            : `cannot create stakeholder research workspace: ${describe(cause)}`,
          code: exists ? 'exists' : 'write-failed',
        },
      ],
    };
  }
  try {
    for (const dir of STAKEHOLDER_WORKSPACE_DIRECTORIES) {
      mkdirSync(join(workspacePath, dir));
    }
    for (const [file, value] of Object.entries(files)) {
      writeFileSync(join(workspacePath, file), `${JSON.stringify(value, null, 2)}\n`, {
        flag: 'wx',
      });
    }
  } catch (cause) {
    return {
      ok: false,
      errors: [
        {
          path: ['workspaceRoot'],
          message: `incomplete workspace ${workspacePath}; inspect it before recreating: ${describe(cause)}`,
          code: 'write-failed',
        },
      ],
    };
  }
  return {
    ok: true,
    workspacePath,
    taskId: validRequest.taskId,
    formatVersion: STAKEHOLDER_WORKSPACE_FORMAT,
    createdAt,
    files: Object.keys(files).sort(),
  };
}

/**
 * Intake integrity inspection for this format, mirroring research-engine-1's
 * inspector: required files present, saved request re-validated against the
 * loaded catalog, catalog snapshot checked for drift, and task identity
 * consistent across the workspace marker, manifest, site context, and
 * research state. It does not verify research outcomes or implement resume.
 */
export function inspectStakeholderWorkspace(
  workspacePath: string,
  catalog: RequestedFieldLookup = requestedFieldLookup,
) {
  const errors: string[] = [];
  const missing = REQUIRED_STAKEHOLDER_WORKSPACE_FILES.filter((file) => {
    const path = join(workspacePath, file);
    return !existsSync(path) || !statSync(path).isFile();
  });
  let taskId: string | undefined;
  try {
    const read = (file: string): unknown =>
      JSON.parse(readFileSync(join(workspacePath, file), 'utf8'));
    checkSnapshot(read('coverage/field-lookup.json'), catalog);
    const request = parseResearchRequest(read('inputs/research-request.json'), catalog);
    taskId = request.taskId;
    const meta = read('workspace.json') as Record<string, unknown>;
    if (meta['formatVersion'] !== STAKEHOLDER_WORKSPACE_FORMAT || meta['taskId'] !== taskId) {
      errors.push('workspace format or task identity mismatch');
    }
    const manifest = DocumentManifest.parse(read('inputs/document-manifest.json'));
    if (manifest.taskId !== taskId) errors.push('document manifest task identity mismatch');
    const context = ResearchResolvedSiteContext.parse(read('inputs/resolved-site-context.json'));
    if (context.taskId !== taskId) errors.push('resolved context task identity mismatch');
    const state = read('plan/research-state.json') as Record<string, unknown>;
    if (state['taskId'] !== taskId) errors.push('research state task identity mismatch');
    // The planning scaffolds must stay readable JSON, including state that
    // later phases maintain.
    read('plan/notes.json');
    read('plan/open-questions.json');
    read('plan/candidate-sources.json');
  } catch (cause) {
    errors.push(cause instanceof Error ? cause.message : String(cause));
  }
  return { valid: missing.length === 0 && errors.length === 0, missing, errors, taskId };
}
