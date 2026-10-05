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
  if (!isAbsolute(workspaceRoot) || workspaceRoot.split(/[\\/]/).includes('..')) {
    throw new WorkspaceError(
      'workspace root must be absolute and contain no .. segments',
      'invalid-path',
    );
  }
  const workspacePath = join(resolve(workspaceRoot), researchWorkspaceDirectory(request.taskId));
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

  mkdirSync(resolve(workspaceRoot), { recursive: true });
  try {
    // Non-recursive reservation refuses existing directories, files and symlinks,
    // including simultaneous initialization of the same task.
    mkdirSync(workspacePath);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new WorkspaceError(
        `workspace ${workspacePath} already exists; refusing to overwrite`,
        'exists',
      );
    }
    throw new WorkspaceError(`cannot create research workspace: ${String(cause)}`);
  }
  try {
    for (const dir of ['inputs', 'coverage', 'plan', 'evidence', 'research', 'output']) {
      mkdirSync(join(workspacePath, dir));
    }
    for (const [file, value] of Object.entries(files)) {
      writeFileSync(join(workspacePath, file), `${JSON.stringify(value, null, 2)}\n`, {
        flag: 'wx',
      });
    }
  } catch (cause) {
    throw new WorkspaceError(
      `incomplete workspace ${workspacePath}; inspect it before recreating: ${String(cause)}`,
    );
  }
  return {
    workspacePath,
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
