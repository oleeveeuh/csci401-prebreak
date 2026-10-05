/**
 * Deterministic workspace initialization.
 *
 * Given a validated ProjectInput and a caller-selected workspace root,
 * create the standard Prebreak project workspace. Guarantees:
 *
 *  - an existing workspace is never overwritten (explicit refusal),
 *  - caller-controlled paths are validated (no traversal outside the root),
 *  - original uploaded files are never touched (the manifest only records
 *    where the caller preserved them),
 *  - every JSON file is written atomically (temp file + rename), so an
 *    interrupted run cannot leave a partially written document,
 *  - the workspace format version and creation time are recorded,
 *  - when the production 139-row catalog is unavailable, the workspace is
 *    seeded with the explicitly labeled development fixture — never with
 *    fabricated production rows.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  CatalogDocument,
  type CatalogDocument as CatalogDocumentType,
  type ProjectInput,
  ProjectInput as ProjectInputSchema,
  type ResolvedSiteContext,
  type ResolvedSiteContextInput,
  ResolvedSiteContext as ResolvedSiteContextSchema,
  type UploadManifest,
  UploadManifest as UploadManifestSchema,
} from '../schemas/index.js';

/** Bump when the workspace layout changes; inspectWorkspace refuses mismatches. */
export const WORKSPACE_FORMAT_VERSION = '2';

/** Error thrown for workspace initialization or inspection failures. */
export class WorkspaceError extends Error {
  constructor(
    message: string,
    readonly kind: 'exists' | 'invalid-path' | 'io' | 'invalid-input' = 'io',
  ) {
    super(message);
    this.name = 'WorkspaceError';
  }
}

/**
 * The explicitly labeled development catalog embedded in the repository.
 * Production catalog data ships in a separate ticket; nothing here may
 * fabricate production rows.
 */
export function developmentCatalogFixture(): CatalogDocumentType {
  return {
    isDevelopmentFixture: true,
    expectedRowCount: 139,
    createdAt: '2026-09-27',
    rows: [
      {
        rowId: 'dev-fixture-1',
        ordinal: 1,
        label: 'DEV FIXTURE — example zoning question',
        question:
          'Development fixture row: replace with the production 139-row catalog (separate ticket).',
        jurisdictions: ['*'],
        suggestedRole: 'zoning-scout',
        kind: 'zoning',
      },
      {
        rowId: 'dev-fixture-2',
        ordinal: 2,
        label: 'DEV FIXTURE — example fee question',
        question:
          'Development fixture row: replace with the production 139-row catalog (separate ticket).',
        jurisdictions: ['*'],
        suggestedRole: 'analyst',
        kind: 'fee',
      },
    ],
  };
}

/** Options for initializeWorkspace. */
export interface InitializeWorkspaceOptions {
  /** Site context resolved by the (future) site-context service. */
  resolvedSiteContext?: ResolvedSiteContextInput;
  /** Manifest of customer uploads, previously preserved by the caller. */
  uploadManifest?: UploadManifest;
  /** Path to a production catalog document to copy into the workspace. */
  productionCatalogPath?: string;
  /**
   * Seed coverage/catalog-139.json with the labeled development fixture when
   * no production catalog is supplied (default true). Set false to fail hard
   * in production runs.
   */
  allowDevelopmentCatalog?: boolean;
  /** Injectable clock (tests). */
  now?: () => Date;
}

/** Result of a successful initialization. */
export interface InitializeResult {
  workspacePath: string;
  /** Created files, workspace-relative, sorted. */
  files: string[];
  formatVersion: string;
  createdAt: string;
  catalogSource: 'production' | 'development-fixture';
}

/** Pending-file envelope so every JSON file parses to a valid document. */
interface PendingEnvelope {
  status: 'pending';
  note: string;
}

function pending(note: string): PendingEnvelope {
  return { status: 'pending', note };
}

/** Sanitize a project id into a single safe path segment. */
export function sanitizeProjectDirName(projectId: string): string {
  const cleaned = projectId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-');
  if (cleaned.length === 0 || cleaned === '.' || cleaned === '..') {
    throw new WorkspaceError(
      `project id "${projectId}" cannot be turned into a safe directory name`,
      'invalid-path',
    );
  }
  return cleaned;
}

/**
 * Validate that a path lies strictly inside a root directory. Exported so
 * writers of workspace files (the lead, scripts) share the initializer's
 * traversal guarantee.
 */
export function assertInsideRoot(root: string, target: string): void {
  const rel = relative(root, target);
  const escapes = rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  if (escapes) {
    throw new WorkspaceError(
      `resolved path ${target} escapes the workspace root ${root}`,
      'invalid-path',
    );
  }
}

/** Write a file atomically: temp file in the same directory, then rename. */
function writeFileAtomic(filePath: string, contents: string): void {
  const tmp = `${filePath}.tmp-${randomBytes(6).toString('hex')}`;
  try {
    writeFileSync(tmp, contents, { flag: 'wx' });
    renameSync(tmp, filePath);
  } catch (cause) {
    try {
      if (existsSync(tmp)) {
        renameSync(tmp, tmp + '.orphan');
      }
    } catch {
      // Best-effort cleanup; the original error is what matters.
    }
    throw new WorkspaceError(
      `failed to write ${filePath}: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
}

/** Initialize a project workspace under workspaceRoot. */
export function initializeWorkspace(
  projectInput: ProjectInput,
  workspaceRoot: string,
  options: InitializeWorkspaceOptions = {},
): InitializeResult {
  const now = options.now ?? (() => new Date());
  const createdAt = now().toISOString();

  // Validate caller input before touching the filesystem.
  const inputParse = ProjectInputSchema.safeParse(projectInput);
  if (!inputParse.success) {
    throw new WorkspaceError(
      `project input is invalid: ${inputParse.error.issues
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join('; ')}`,
      'invalid-input',
    );
  }
  let siteContext: ResolvedSiteContext;
  if (options.resolvedSiteContext !== undefined) {
    const ctxParse = ResolvedSiteContextSchema.safeParse(options.resolvedSiteContext);
    if (!ctxParse.success) {
      throw new WorkspaceError(
        `resolved site context is invalid: ${ctxParse.error.issues
          .map((i) => `${i.path.join('.')}: ${i.message}`)
          .join('; ')}`,
        'invalid-input',
      );
    }
    if (ctxParse.data.projectId !== inputParse.data.projectId) {
      throw new WorkspaceError(
        'resolved site context projectId does not match the project input',
        'invalid-input',
      );
    }
    siteContext = ctxParse.data;
  } else {
    // An unresolved site is valid intake. Do not copy applicant claims into
    // resolved facts or invent an address, city, or permitting jurisdiction.
    siteContext = ResolvedSiteContextSchema.parse({ projectId: inputParse.data.projectId });
  }
  if (options.uploadManifest !== undefined) {
    const manifestParse = UploadManifestSchema.safeParse(options.uploadManifest);
    if (!manifestParse.success) {
      throw new WorkspaceError(
        `upload manifest is invalid: ${manifestParse.error.issues
          .map((i) => `${i.path.join('.')}: ${i.message}`)
          .join('; ')}`,
        'invalid-input',
      );
    }
    if (manifestParse.data.projectId !== inputParse.data.projectId) {
      throw new WorkspaceError(
        'upload manifest projectId does not match the project input',
        'invalid-input',
      );
    }
  }

  // Validate and resolve paths. Traversal is checked on the RAW caller
  // string, before normalization could quietly fold ".." away.
  if (!isAbsolute(workspaceRoot)) {
    throw new WorkspaceError(`workspace root must be absolute: "${workspaceRoot}"`, 'invalid-path');
  }
  if (workspaceRoot.split(/[\\/]/).includes('..')) {
    throw new WorkspaceError(
      `workspace root must not contain ".." segments: "${workspaceRoot}"`,
      'invalid-path',
    );
  }
  const root = resolve(workspaceRoot);
  const workspacePath = join(root, sanitizeProjectDirName(inputParse.data.projectId));
  assertInsideRoot(root, workspacePath);
  if (existsSync(workspacePath)) {
    throw new WorkspaceError(
      `workspace ${workspacePath} already exists; refusing to overwrite an existing project workspace`,
      'exists',
    );
  }

  // Resolve catalog content up front so an unavailable catalog fails before
  // any directory is created.
  let catalogJson: string;
  let catalogSource: InitializeResult['catalogSource'];
  if (options.productionCatalogPath !== undefined) {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(options.productionCatalogPath, 'utf8'));
    } catch (cause) {
      throw new WorkspaceError(
        `production catalog at ${options.productionCatalogPath} is unavailable: ` +
          `${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
    const doc = CatalogDocument.parse(raw);
    if (doc.isDevelopmentFixture) {
      throw new WorkspaceError(
        `catalog at ${options.productionCatalogPath} is a development fixture; ` +
          'pass allowDevelopmentCatalog instead of productionCatalogPath to use it',
        'invalid-input',
      );
    }
    if (doc.rows.length !== doc.expectedRowCount) {
      throw new WorkspaceError(
        `production catalog declares ${doc.expectedRowCount} rows but contains ${doc.rows.length}`,
        'invalid-input',
      );
    }
    catalogJson = `${JSON.stringify(doc, null, 2)}\n`;
    catalogSource = 'production';
  } else if (options.allowDevelopmentCatalog === false) {
    throw new WorkspaceError(
      'production 139-row catalog is not available and allowDevelopmentCatalog is false; ' +
        'supply productionCatalogPath to proceed',
      'invalid-input',
    );
  } else {
    catalogJson = `${JSON.stringify(developmentCatalogFixture(), null, 2)}\n`;
    catalogSource = 'development-fixture';
  }

  // Directories first (recursive), then files.
  const dirs = [
    '',
    'inputs',
    'plan',
    'coverage',
    'evidence',
    join('research', 'scouts'),
    'audit',
    'verification',
    'output',
  ];
  try {
    for (const dir of dirs) {
      mkdirSync(join(workspacePath, dir), { recursive: true });
    }
  } catch (cause) {
    throw new WorkspaceError(
      `failed to create workspace directories under ${workspacePath}: ` +
        `${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }

  const files: Array<{ rel: string; contents: string }> = [];
  const addJson = (rel: string, value: unknown) =>
    files.push({ rel, contents: `${JSON.stringify(value, null, 2)}\n` });

  addJson('workspace.json', {
    formatVersion: WORKSPACE_FORMAT_VERSION,
    createdAt,
    projectId: inputParse.data.projectId,
  });
  addJson('inputs/project-input.json', inputParse.data);
  addJson('inputs/resolved-site-context.json', siteContext);
  addJson(
    'inputs/uploads-manifest.json',
    options.uploadManifest ?? { projectId: inputParse.data.projectId, entries: [], createdAt },
  );
  addJson('inputs/site-model-context.json', pending('awaiting site model construction'));
  addJson('plan/research-plan.json', {
    planVersion: 1,
    projectId: inputParse.data.projectId,
    status: 'placeholder',
    note: 'Created by workspace initialization; the Workspace Lead replaces this with the real plan.',
    createdAt,
    tasks: [],
  });
  addJson('plan/open-questions.json', { questions: [] });
  addJson('plan/task-status.json', { tasks: {} });
  files.push({ rel: 'coverage/catalog-139.json', contents: catalogJson });
  // Evidence ledger files: JSONL, empty until research writes lines.
  files.push({ rel: 'evidence/sources.jsonl', contents: '' });
  files.push({ rel: 'evidence/evidence-items.jsonl', contents: '' });
  files.push({ rel: 'evidence/claims.jsonl', contents: '' });
  files.push({ rel: 'evidence/conflicts.jsonl', contents: '' });
  addJson('audit/audit-draft.json', pending('awaiting run completion'));
  addJson('verification/evidence-verification.json', pending('awaiting evidence verification'));
  addJson('verification/judge-verdict.json', pending('awaiting judge verdict'));
  addJson('output/candidate.json', pending('awaiting candidate compilation'));
  addJson('output/final.json', pending('awaiting final compilation'));

  try {
    for (const file of files) {
      writeFileAtomic(join(workspacePath, file.rel), file.contents);
    }
  } catch (cause) {
    throw new WorkspaceError(
      `workspace ${workspacePath} was partially created and must be removed by hand: ` +
        `${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }

  return {
    workspacePath,
    files: files.map((f) => f.rel).sort(),
    formatVersion: WORKSPACE_FORMAT_VERSION,
    createdAt,
    catalogSource,
  };
}

/** Result of inspecting an existing workspace. */
export interface WorkspaceInspection {
  valid: boolean;
  missing: string[];
  formatVersion: string | undefined;
  createdAt: string | undefined;
  projectId: string | undefined;
}

/** Required files for a valid workspace of the current format version. */
export const REQUIRED_WORKSPACE_FILES: readonly string[] = [
  'workspace.json',
  'inputs/project-input.json',
  'inputs/resolved-site-context.json',
  'inputs/uploads-manifest.json',
  'inputs/site-model-context.json',
  'plan/research-plan.json',
  'plan/open-questions.json',
  'plan/task-status.json',
  'coverage/catalog-139.json',
  'evidence/sources.jsonl',
  'evidence/evidence-items.jsonl',
  'evidence/claims.jsonl',
  'evidence/conflicts.jsonl',
  'audit/audit-draft.json',
  'verification/evidence-verification.json',
  'verification/judge-verdict.json',
  'output/candidate.json',
  'output/final.json',
];

/** Inspect a workspace: metadata plus presence of every required file. */
export function inspectWorkspace(workspacePath: string): WorkspaceInspection {
  const missing = REQUIRED_WORKSPACE_FILES.filter(
    (rel) => !existsSync(join(workspacePath, rel)) || !statSync(join(workspacePath, rel)).isFile(),
  );
  let formatVersion: string | undefined;
  let createdAt: string | undefined;
  let projectId: string | undefined;
  try {
    const meta = JSON.parse(readFileSync(join(workspacePath, 'workspace.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    if (typeof meta['formatVersion'] === 'string') {
      formatVersion = meta['formatVersion'];
    }
    if (typeof meta['createdAt'] === 'string') {
      createdAt = meta['createdAt'];
    }
    if (typeof meta['projectId'] === 'string') {
      projectId = meta['projectId'];
    }
  } catch {
    // Metadata unreadable: the missing-file list already says the workspace is broken.
  }
  return {
    valid: missing.length === 0 && formatVersion === WORKSPACE_FORMAT_VERSION,
    missing,
    formatVersion,
    createdAt,
    projectId,
  };
}
