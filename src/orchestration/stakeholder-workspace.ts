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
 * is ever used as a filesystem path — and reservation and writes go through
 * the shared writeTaskWorkspace mechanism (non-recursive mkdir that refuses
 * existing directories, files, and symlinks), which this initializer shares
 * with research-engine-1 so the two cannot drift apart.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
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
  writeTaskWorkspace,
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

/**
 * Initialize the workspace. All validation happens before any filesystem
 * write: an invalid request, a manifest that does not correspond to the
 * request's documents, a task mismatch, or an unusable root leaves the root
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

  // 3b. The manifest must describe exactly this request's documents — same
  // IDs, display names, and paths, in the same order. The canonical path is
  // paired too: later stages resolve against normalizedPath, so a manifest
  // whose resolution key diverges from the referenced document (possible in
  // any schema-valid caller-supplied manifest, not only builder output) must
  // not become the workspace's permanent baseline. A manifest from an earlier
  // revision of the same task is rejected for the same reason.
  if (validManifest.entries.length !== validRequest.documents.length) {
    return {
      ok: false,
      errors: [
        {
          path: ['manifest', 'entries'],
          message: `manifest has ${validManifest.entries.length} entries but the request references ${validRequest.documents.length} documents`,
          code: 'invalid-input',
        },
      ],
    };
  }
  const mismatched = validManifest.entries.findIndex(
    (entry, index) =>
      entry.documentId !== validRequest.documents[index]!.id ||
      entry.displayName !== validRequest.documents[index]!.name ||
      entry.originalPath !== validRequest.documents[index]!.path ||
      entry.normalizedPath !== validRequest.documents[index]!.path,
  );
  if (mismatched !== -1) {
    return {
      ok: false,
      errors: [
        {
          path: ['manifest', 'entries', mismatched],
          message: `manifest entry ${mismatched} (${validManifest.entries[mismatched]!.documentId}) does not correspond to the request's document ${validRequest.documents[mismatched]!.id}`,
          code: 'invalid-input',
        },
      ],
    };
  }

  // 4. Snapshot the lookup and self-check it. A malformed caller-supplied
  // catalog is a structured failure like every other input problem, never a
  // thrown parser error.
  const snapshot = FieldLookupSnapshot.safeParse({
    version: catalog.catalogVersion,
    id: catalog.catalogId,
    fieldCount: catalog.fieldIds.size,
    fields: Array.from(catalog.fieldIds, (id) => ({ id })),
  });
  if (!snapshot.success) {
    const reasons = zodIssuesToErrors(snapshot.error)
      .map((issue) => issue.message)
      .join('; ');
    return {
      ok: false,
      errors: [
        {
          path: ['catalog'],
          message: `the supplied catalog cannot produce a valid field lookup snapshot: ${reasons}`,
          code: 'invalid-input',
        },
      ],
    };
  }
  const lookupSnapshot = snapshot.data;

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

  // 5. Reserve and write through the shared workspace mechanism, so the two
  // initializers cannot drift apart: non-recursive reservation refuses
  // existing directories, files, and symlinks — no silent overwrite, no
  // automatic resume — and every filesystem condition comes back structured.
  const written = writeTaskWorkspace({
    workspaceRoot,
    taskDirectory: researchWorkspaceDirectory(validRequest.taskId),
    directories: STAKEHOLDER_WORKSPACE_DIRECTORIES,
    files,
  });
  if (!written.ok) {
    return {
      ok: false,
      errors: [
        {
          path: ['workspaceRoot'],
          message: written.message,
          code:
            written.reason === 'invalid-path'
              ? 'invalid-path'
              : written.reason === 'exists'
                ? 'exists'
                : 'write-failed',
        },
      ],
    };
  }
  return {
    ok: true,
    workspacePath: written.workspacePath,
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
