/** Standalone request intake; no application project, model call or document extraction. */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import {
  parseResearchRequest,
  ResearchResolvedSiteContext,
  type RequestedFieldLookup,
} from '../schemas/research-request.js';
import { requestedFieldLookup } from '../schemas/field-catalog.js';
import { WorkspaceError } from './workspace-initializer.js';

// Deliberately incompatible with the legacy format-2 mock Workspace Lead.
export const RESEARCH_WORKSPACE_FORMAT = 'research-engine-1';
/** How plan/research-state.json describes the prior findings carried in the request. */
export const EXISTING_FINDINGS_HANDLING = 'preserved-schema-validated-in-request';
export const REQUIRED_RESEARCH_WORKSPACE_FILES = [
  'workspace.json',
  'inputs/research-request.json',
  'inputs/resolved-site-context.json',
  'inputs/document-references.json',
  'coverage/field-lookup.json',
  'plan/research-state.json',
] as const;

/** A persisted ID snapshot is bookkeeping, not a second catalog loader. */
export const FieldLookupSnapshot = z
  .strictObject({
    version: z.number().int().positive(),
    id: z.string().min(1),
    fieldCount: z.number().int().positive(),
    fields: z.array(z.strictObject({ id: z.string().min(1) })).min(1),
  })
  .superRefine((snapshot, ctx) => {
    const ids = snapshot.fields.map((field) => field.id);
    if (snapshot.fieldCount !== ids.length || new Set(ids).size !== ids.length) {
      ctx.addIssue({
        code: 'custom',
        message: 'field lookup snapshot has an inconsistent count or duplicate IDs',
      });
    }
  });

/** Validates a saved snapshot against the loaded catalog. Throws on drift. */
export function checkSnapshot(input: unknown, catalog: RequestedFieldLookup) {
  const snapshot = FieldLookupSnapshot.parse(input);
  if (
    snapshot.id !== catalog.catalogId ||
    snapshot.version !== catalog.catalogVersion ||
    snapshot.fieldCount !== catalog.fieldIds.size ||
    snapshot.fields.some((field) => !catalog.fieldIds.has(field.id))
  ) {
    throw new WorkspaceError(
      'field lookup snapshot does not match the loaded PB-005 catalog',
      'invalid-input',
    );
  }
  return snapshot;
}

/** Hash task identity into a portable segment; never use caller text as a path. */
export function researchWorkspaceDirectory(taskId: string): string {
  return `task-${createHash('sha256').update(taskId).digest('hex')}`;
}

/** Why a task workspace could not be written; callers map these to their own error styles. */
export type WorkspaceWriteFailureReason =
  'invalid-path' | 'exists' | 'creation-failed' | 'write-failed';

export type WorkspaceWriteResult =
  | { ok: true; workspacePath: string }
  | { ok: false; reason: WorkspaceWriteFailureReason; message: string };

const describeCause = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

/**
 * The one reserve-and-write mechanism behind every workspace initializer:
 * validate the root textually, create it, reserve the task directory with a
 * non-recursive mkdir — refusing existing directories, files, and symlinks,
 * so nothing is ever silently overwritten, including simultaneous
 * initialization of the same task — then create the phase directories and
 * write each file exactly once ('wx') in iteration order, ready marker last.
 * Callers supply already-validated contents and map the structured failures
 * to their own error style, so the two initializers cannot drift apart.
 */
export function writeTaskWorkspace(input: {
  workspaceRoot: string;
  /** Directory segment under the root, e.g. researchWorkspaceDirectory(taskId). */
  taskDirectory: string;
  directories: readonly string[];
  /** Written in iteration order; the ready marker must be the last entry. */
  files: Record<string, unknown>;
}): WorkspaceWriteResult {
  const { workspaceRoot, taskDirectory, directories, files } = input;
  if (!isAbsolute(workspaceRoot) || workspaceRoot.split(/[\\/]/).includes('..')) {
    return {
      ok: false,
      reason: 'invalid-path',
      message: 'workspace root must be absolute and contain no .. segments',
    };
  }
  const workspacePath = join(resolve(workspaceRoot), taskDirectory);
  try {
    mkdirSync(resolve(workspaceRoot), { recursive: true });
  } catch (cause) {
    return {
      ok: false,
      reason: 'creation-failed',
      message: `cannot create the workspace root: ${describeCause(cause)}`,
    };
  }
  try {
    mkdirSync(workspacePath);
  } catch (cause) {
    const exists = (cause as NodeJS.ErrnoException).code === 'EEXIST';
    return {
      ok: false,
      reason: exists ? 'exists' : 'creation-failed',
      message: exists
        ? `workspace ${workspacePath} already exists; refusing to overwrite`
        : `cannot create the task workspace: ${describeCause(cause)}`,
    };
  }
  try {
    for (const dir of directories) {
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
      reason: 'write-failed',
      message: `incomplete workspace ${workspacePath}; inspect it before recreating: ${describeCause(cause)}`,
    };
  }
  return { ok: true, workspacePath };
}

export function initializeResearchWorkspace(
  input: unknown,
  workspaceRoot: string,
  catalog: RequestedFieldLookup = requestedFieldLookup,
  options: { now?: () => Date } = {},
) {
  // Snapshot and validate the lookup before any writes. No dev-catalog fallback.
  const lookupSnapshot = checkSnapshot(
    {
      version: catalog.catalogVersion,
      id: catalog.catalogId,
      fieldCount: catalog.fieldIds.size,
      fields: Array.from(catalog.fieldIds, (id) => ({ id })),
    },
    catalog,
  );
  const request = parseResearchRequest(input, catalog);
  // PB-004's Finding schema trims text per its own output conventions, but
  // the workspace is the sponsor's audit trail: persist the findings exactly
  // as they were supplied, after validation has accepted them.
  const persistedRequest = {
    ...request,
    existingFindings: (input as { existingFindings: unknown[] }).existingFindings,
  };
  // Root validation and reservation live in writeTaskWorkspace below; an
  // unusable root throws after input validation, before anything is written.
  const createdAt = (options.now ?? (() => new Date()))().toISOString();
  const files: Record<string, unknown> = {
    'inputs/research-request.json': persistedRequest,
    'inputs/resolved-site-context.json': ResearchResolvedSiteContext.parse({
      taskId: request.taskId,
    }),
    'inputs/document-references.json': {
      taskId: request.taskId,
      pathBase: 'caller-input-bundle',
      documents: request.documents.map((reference) => ({ reference, status: 'reference-only' })),
    },
    // Membership snapshot of PB-005; inspection checks it against the loaded catalog.
    'coverage/field-lookup.json': lookupSnapshot,
    'plan/research-state.json': {
      taskId: request.taskId,
      status: 'initialized',
      requestedFieldIds: request.requestedFieldIds,
      attemptedFieldIds: [],
      remainingFieldIds: request.requestedFieldIds,
      existingFindingsHandling: EXISTING_FINDINGS_HANDLING,
    },
    // Written last: incomplete writes never receive a ready workspace marker.
    'workspace.json': {
      formatVersion: RESEARCH_WORKSPACE_FORMAT,
      taskId: request.taskId,
      createdAt,
    },
  };

  const written = writeTaskWorkspace({
    workspaceRoot,
    taskDirectory: researchWorkspaceDirectory(request.taskId),
    directories: ['inputs', 'coverage', 'plan', 'evidence', 'research', 'output'],
    files,
  });
  if (!written.ok) {
    throw new WorkspaceError(
      written.message,
      written.reason === 'invalid-path' || written.reason === 'exists' ? written.reason : 'io',
    );
  }
  return {
    workspacePath: written.workspacePath,
    taskId: request.taskId,
    formatVersion: RESEARCH_WORKSPACE_FORMAT,
    createdAt,
    files: Object.keys(files).sort(),
  };
}

/** Intake integrity inspection; does not verify findings or implement resume. */
export function inspectResearchWorkspace(
  workspacePath: string,
  catalog: RequestedFieldLookup = requestedFieldLookup,
) {
  const errors: string[] = [];
  const missing = REQUIRED_RESEARCH_WORKSPACE_FILES.filter((file) => {
    const path = join(workspacePath, file);
    try {
      return !existsSync(path) || !statSync(path).isFile();
    } catch {
      // existsSync and statSync see different instants: a file removed (or
      // made unstattable) in between must be reported as missing, not thrown.
      return true;
    }
  });
  let taskId: string | undefined;
  try {
    const read = (file: string): unknown =>
      JSON.parse(readFileSync(join(workspacePath, file), 'utf8'));
    checkSnapshot(read('coverage/field-lookup.json'), catalog);
    const request = parseResearchRequest(read('inputs/research-request.json'), catalog);
    taskId = request.taskId;
    const meta = read('workspace.json') as Record<string, unknown>;
    if (meta['formatVersion'] !== RESEARCH_WORKSPACE_FORMAT || meta['taskId'] !== taskId) {
      errors.push('workspace format or task identity mismatch');
    }
    const context = ResearchResolvedSiteContext.parse(read('inputs/resolved-site-context.json'));
    if (context.taskId !== taskId) errors.push('resolved context task identity mismatch');
    // Ensure all required JSON is readable, including state maintained by later tasks.
    read('inputs/document-references.json');
    read('plan/research-state.json');
  } catch (cause) {
    errors.push(cause instanceof Error ? cause.message : String(cause));
  }
  return { valid: missing.length === 0 && errors.length === 0, missing, errors, taskId };
}
