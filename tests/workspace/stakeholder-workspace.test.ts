import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildDocumentManifestFromDocuments } from '../../src/orchestration/document-manifest.js';
import {
  inspectResearchWorkspace,
  researchWorkspaceDirectory,
} from '../../src/orchestration/research-workspace.js';
import {
  initializeStakeholderWorkspace,
  inspectStakeholderWorkspace,
  REQUIRED_STAKEHOLDER_WORKSPACE_FILES,
  STAKEHOLDER_WORKSPACE_DIRECTORIES,
  STAKEHOLDER_WORKSPACE_FORMAT,
} from '../../src/orchestration/stakeholder-workspace.js';
import {
  parseResearchRequest,
  requestedFieldLookup,
  ResearchRequest,
} from '../../src/schemas/index.js';

const sponsorExample = () =>
  ResearchRequest.parse(JSON.parse(readFileSync('examples/sponsor/input.example.json', 'utf8')));

// Known bytes and their precomputed SHA-256 (see the PB-009 tests for the set).
const PDF_BYTES = '%PDF-1.7\n% prebreak fixture\n';
const PDF_SHA256 = 'd44114a70d8b5b8e55781b9d7e929e0b64b9373298998c14e72ce1923028fb02';

const roots: string[] = [];
const newRoot = () => {
  const path = mkdtempSync(join(tmpdir(), 'prebreak-stakeholder-test-'));
  roots.push(path);
  return path;
};
const write = (bundleRoot: string, path: string, bytes: string = PDF_BYTES) => {
  const absolute = join(bundleRoot, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, bytes);
};
afterEach(() => {
  for (const path of roots.splice(0)) {
    // Resolve and bound every recursive cleanup to this test's temp directory.
    const rel = relative(resolve(tmpdir()), resolve(path));
    if (isAbsolute(rel) || !/^prebreak-stakeholder-test-[^\\/]+$/.test(rel)) {
      throw new Error('unsafe test cleanup');
    }
    rmSync(path, { recursive: true, force: true });
  }
});
const read = (workspace: string, file: string) =>
  JSON.parse(readFileSync(join(workspace, file), 'utf8'));

/** Build a manifest through the real PB-009 builder, failing the test if it cannot. */
const buildManifest = (
  taskId: string,
  documents: Array<{ id: string; name: string; path: string }>,
) => {
  const bundleRoot = newRoot();
  for (const document of documents) {
    if (document.path === 'documents/project-description.pdf') {
      write(bundleRoot, document.path, PDF_BYTES);
    }
    // Any other referenced path is deliberately left absent, so its manifest
    // entry records unavailability through the real PB-009 pipeline.
  }
  const result = buildDocumentManifestFromDocuments({ taskId, documents }, bundleRoot);
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('manifest build failed');
  return result.manifest;
};

describe('stakeholder workspace initialization', () => {
  it('initializes a durable workspace from a valid request and a PB-009 manifest', () => {
    const request = sponsorExample();
    const manifest = buildManifest(request.taskId, [
      { id: 'doc-1', name: 'Project description.pdf', path: 'documents/project-description.pdf' },
    ]);
    const root = newRoot();
    const result = initializeStakeholderWorkspace(request, manifest, root, {
      now: () => new Date(0),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.taskId).toBe(request.taskId);
    expect(result.formatVersion).toBe(STAKEHOLDER_WORKSPACE_FORMAT);
    expect(result.createdAt).toBe('1970-01-01T00:00:00.000Z');
    expect(result.workspacePath).toBe(join(root, researchWorkspaceDirectory(request.taskId)));
    expect(result.files).toEqual([...REQUIRED_STAKEHOLDER_WORKSPACE_FILES].sort());
    expect(read(result.workspacePath, 'workspace.json')).toEqual({
      formatVersion: STAKEHOLDER_WORKSPACE_FORMAT,
      taskId: request.taskId,
      createdAt: '1970-01-01T00:00:00.000Z',
    });
  });

  it('creates the expected directory structure for later research phases', () => {
    const request = sponsorExample();
    const { workspacePath } = (() => {
      const result = initializeStakeholderWorkspace(
        request,
        buildManifest(request.taskId, []),
        newRoot(),
      );
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('initialization failed');
      return { workspacePath: result.workspacePath };
    })();
    // Seven phase directories plus the workspace marker, nothing stray.
    expect(readdirSync(workspacePath).sort()).toEqual([
      ...[...STAKEHOLDER_WORKSPACE_DIRECTORIES].sort(),
      'workspace.json',
    ]);
    // Planning-phase scaffolds start empty and task-scoped.
    expect(read(workspacePath, 'plan/notes.json')).toEqual({ taskId: request.taskId, notes: [] });
    expect(read(workspacePath, 'plan/open-questions.json')).toEqual({
      taskId: request.taskId,
      questions: [],
    });
    expect(read(workspacePath, 'plan/candidate-sources.json')).toEqual({
      taskId: request.taskId,
      sources: [],
    });
    // Supplied claims never become resolved facts at initialization.
    const context = read(workspacePath, 'inputs/resolved-site-context.json');
    for (const [key, value] of Object.entries(context)) {
      if (key !== 'taskId') expect(value, key).toBeNull();
    }
  });

  it('persists the validated request as an immutable snapshot without schema trimming', () => {
    const request = sponsorExample();
    const existingFindings = [
      {
        fieldId: ' parcel.apn ',
        status: 'evidenced',
        value: { kind: 'text', value: ' 0123-456-789 ' },
        sourceIds: [' county-assessor '],
        inputFactIds: [],
        candidates: [],
        documentTypes: [' assessor-pdf '],
      },
    ];
    const supplied = { ...request, existingFindings };
    const result = initializeStakeholderWorkspace(
      supplied,
      buildManifest(request.taskId, []),
      newRoot(),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // The saved request is the audit trail: whitespace supplied by the
    // stakeholder survives even though validation trims it.
    expect(read(result.workspacePath, 'inputs/research-request.json')).toEqual(supplied);
  });

  it('persists the PB-009 document manifest verbatim, including unavailable entries', () => {
    const request = sponsorExample();
    const manifest = buildManifest(request.taskId, [
      { id: 'doc-1', name: 'Project description.pdf', path: 'documents/project-description.pdf' },
      { id: 'doc-2', name: 'Never supplied.pdf', path: 'documents/never-supplied.pdf' },
    ]);
    const result = initializeStakeholderWorkspace(request, manifest, newRoot());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(read(result.workspacePath, 'inputs/document-manifest.json')).toEqual(manifest);
    expect(read(result.workspacePath, 'inputs/document-manifest.json').entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ documentId: 'doc-1', status: 'available', sha256: PDF_SHA256 }),
        expect.objectContaining({ documentId: 'doc-2', status: 'missing', sha256: null }),
      ]),
    );
  });

  it('records catalog identity and version information for reproducibility', () => {
    const request = sponsorExample();
    const result = initializeStakeholderWorkspace(
      request,
      buildManifest(request.taskId, []),
      newRoot(),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const snapshot = read(result.workspacePath, 'coverage/field-lookup.json');
    expect(snapshot).toMatchObject({
      id: requestedFieldLookup.catalogId,
      version: requestedFieldLookup.catalogVersion,
      fieldCount: requestedFieldLookup.fieldIds.size,
    });
    expect(snapshot.fields).toHaveLength(requestedFieldLookup.fieldIds.size);
    for (const fieldId of request.requestedFieldIds) {
      expect(snapshot.fields.map((field: { id: string }) => field.id)).toContain(fieldId);
    }
  });

  it('contains hostile task IDs as hashed directory names', () => {
    const request = sponsorExample();
    const taskId = '../../escaped-task';
    const root = newRoot();
    const result = initializeStakeholderWorkspace(
      { ...request, taskId },
      buildManifest(taskId, []),
      root,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // The caller's text is never a path: the directory is a hash segment.
    expect(relative(root, result.workspacePath)).toMatch(/^task-[a-f0-9]{64}$/);
    expect(readdirSync(root)).toEqual([researchWorkspaceDirectory(taskId)]);
    expect(read(result.workspacePath, 'workspace.json').taskId).toBe(taskId);
  });

  it('refuses to silently overwrite an existing task workspace', () => {
    const request = sponsorExample();
    const root = newRoot();
    const first = initializeStakeholderWorkspace(request, buildManifest(request.taskId, []), root);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const stateFile = join(first.workspacePath, 'plan/research-state.json');
    writeFileSync(stateFile, 'preserve this progress');
    const second = initializeStakeholderWorkspace(request, buildManifest(request.taskId, []), root);
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.errors[0]).toMatchObject({ code: 'exists' });
    expect(second.errors[0]!.message).toMatch(/already exists/);
    expect(readFileSync(stateFile, 'utf8')).toBe('preserve this progress');
  });

  it('refuses a task path occupied by anything other than a fresh directory', () => {
    const request = sponsorExample();
    const root = newRoot();
    const taskPath = join(root, researchWorkspaceDirectory(request.taskId));
    writeFileSync(taskPath, 'not a workspace');
    const result = initializeStakeholderWorkspace(request, buildManifest(request.taskId, []), root);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]).toMatchObject({ code: 'exists' });
    expect(readFileSync(taskPath, 'utf8')).toBe('not a workspace');
  });

  it('initializes normally when the manifest contains problematic documents', () => {
    const request = sponsorExample();
    const bundleRoot = newRoot();
    write(bundleRoot, 'documents/available.pdf', PDF_BYTES);
    // A directory where a document was expected: unreadable, through PB-009.
    mkdirSync(join(bundleRoot, 'documents/fax.pdf'), { recursive: true });
    const manifestResult = buildDocumentManifestFromDocuments(
      {
        taskId: request.taskId,
        documents: [
          { id: 'doc-1', name: 'a', path: 'documents/available.pdf' },
          { id: 'doc-2', name: 'b', path: 'documents/fax.pdf' },
          { id: 'doc-3', name: 'c', path: 'documents/gone.pdf' },
        ],
      },
      bundleRoot,
    );
    expect(manifestResult.ok).toBe(true);
    if (!manifestResult.ok) return;
    const result = initializeStakeholderWorkspace(request, manifestResult.manifest, newRoot());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const persisted = read(result.workspacePath, 'inputs/document-manifest.json');
    expect(persisted.entries.map((entry: { status: string }) => entry.status)).toEqual([
      'available',
      'unreadable',
      'missing',
    ]);
    // The task still starts with every requested field remaining.
    expect(read(result.workspacePath, 'plan/research-state.json')).toMatchObject({
      status: 'initialized',
      attemptedFieldIds: [],
      remainingFieldIds: request.requestedFieldIds,
    });
  });

  it('works with the shared PB-006 request fixtures end to end', () => {
    for (const name of ['request-valid-sponsor.json', 'request-valid-no-documents.json']) {
      const fixture: unknown = JSON.parse(
        readFileSync(join('tests/fixtures/pb-006', name), 'utf8'),
      );
      const request = parseResearchRequest(fixture);
      const manifest = buildManifest(
        request.taskId,
        request.documents.map(({ id, name, path }) => ({ id, name, path })),
      );
      const result = initializeStakeholderWorkspace(request, manifest, newRoot());
      expect(result.ok, name).toBe(true);
      if (!result.ok) return;
      expect(result.taskId).toBe(request.taskId);
      expect(read(result.workspacePath, 'inputs/research-request.json')).toEqual(request);
    }
  });

  it('rejects invalid requests before creating anything', () => {
    const request = sponsorExample();
    const root = newRoot();
    const result = initializeStakeholderWorkspace(
      { ...request, requestedFieldIds: ['parcel.typo'] },
      buildManifest(request.taskId, []),
      root,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]).toMatchObject({ code: 'invalid-input' });
    expect(result.errors.some((error) => /unknown field ID/.test(error.message))).toBe(true);
    expect(readdirSync(root)).toEqual([]);
  });

  it('rejects a manifest that describes a different task', () => {
    const request = sponsorExample();
    const root = newRoot();
    const result = initializeStakeholderWorkspace(request, buildManifest('another-task', []), root);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]).toMatchObject({
      path: ['manifest', 'taskId'],
      code: 'invalid-input',
    });
    expect(readdirSync(root)).toEqual([]);
  });

  it('rejects an unusable workspace root', () => {
    const request = sponsorExample();
    const result = initializeStakeholderWorkspace(
      request,
      buildManifest(request.taskId, []),
      'relative-root',
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]).toMatchObject({ path: ['workspaceRoot'], code: 'invalid-path' });
  });

  it('writes every file inside the workspace root only', () => {
    const request = sponsorExample();
    const root = newRoot();
    const result = initializeStakeholderWorkspace(request, buildManifest(request.taskId, []), root);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((entry) => {
        const path = join(dir, entry);
        return statSync(path).isDirectory() ? walk(path) : [path];
      });
    for (const path of walk(root)) {
      expect(relative(root, path).startsWith('..'), path).toBe(false);
    }
    expect(walk(root)).toHaveLength(REQUIRED_STAKEHOLDER_WORKSPACE_FILES.length);
  });

  it('reports a root that cannot be created as a structured write failure', () => {
    const request = sponsorExample();
    const root = newRoot();
    // A file where the root should be: creating the root must fail without
    // throwing and without touching the file.
    const fileRoot = join(root, 'occupied');
    writeFileSync(fileRoot, 'not a directory');
    const result = initializeStakeholderWorkspace(
      request,
      buildManifest(request.taskId, []),
      fileRoot,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]).toMatchObject({ path: ['workspaceRoot'], code: 'write-failed' });
    expect(readFileSync(fileRoot, 'utf8')).toBe('not a directory');
  });

  it.skipIf(process.platform === 'win32')(
    'reports an unwritable root as a structured write failure',
    () => {
      const request = sponsorExample();
      const root = newRoot();
      chmodSync(root, 0o500);
      try {
        const result = initializeStakeholderWorkspace(
          request,
          buildManifest(request.taskId, []),
          root,
        );
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.errors[0]).toMatchObject({
          path: ['workspaceRoot'],
          code: 'write-failed',
        });
        expect(readdirSync(root)).toEqual([]);
      } finally {
        // Restore so the guarded afterEach cleanup can remove the root.
        chmodSync(root, 0o700);
      }
    },
  );

  it('persists a manifest with a corrupt-status entry verbatim', () => {
    const request = sponsorExample();
    const manifest = buildManifest(request.taskId, [
      { id: 'doc-1', name: 'a', path: 'documents/project-description.pdf' },
    ]);
    const corruptEntry = {
      documentId: 'doc-9',
      displayName: 'mislabeled.pdf',
      originalPath: 'documents/mislabeled.pdf',
      normalizedPath: 'documents/mislabeled.pdf',
      status: 'corrupt',
      reason: 'declares format pdf but the bytes carry no %PDF- header',
      sizeBytes: 12,
      sha256: 'a'.repeat(64),
      format: null,
    };
    const withCorrupt = { ...manifest, entries: [...manifest.entries, corruptEntry] };
    const result = initializeStakeholderWorkspace(request, withCorrupt, newRoot());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // The workspace never re-judges PB-009's verdicts: corrupt entries stay
    // corrupt, with their reasons intact for the stages that report them.
    expect(read(result.workspacePath, 'inputs/document-manifest.json')).toEqual(withCorrupt);
  });
});

describe('stakeholder workspace inspection', () => {
  it('validates a freshly initialized workspace', () => {
    const request = sponsorExample();
    const root = newRoot();
    const result = initializeStakeholderWorkspace(request, buildManifest(request.taskId, []), root);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(inspectStakeholderWorkspace(result.workspacePath)).toEqual({
      valid: true,
      missing: [],
      errors: [],
      taskId: request.taskId,
    });
  });

  it('detects missing files', () => {
    const request = sponsorExample();
    const root = newRoot();
    const result = initializeStakeholderWorkspace(request, buildManifest(request.taskId, []), root);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    rmSync(join(result.workspacePath, 'plan/notes.json'));
    const inspection = inspectStakeholderWorkspace(result.workspacePath);
    expect(inspection.valid).toBe(false);
    expect(inspection.missing).toEqual(['plan/notes.json']);
  });

  it('detects format tampering and task identity drift', () => {
    const request = sponsorExample();
    const root = newRoot();
    const result = initializeStakeholderWorkspace(request, buildManifest(request.taskId, []), root);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const workspace = result.workspacePath;
    const meta = read(workspace, 'workspace.json');
    writeFileSync(
      join(workspace, 'workspace.json'),
      JSON.stringify({ ...meta, formatVersion: 'research-engine-1' }),
    );
    expect(inspectStakeholderWorkspace(workspace).errors).toContain(
      'workspace format or task identity mismatch',
    );
    const manifest = read(workspace, 'inputs/document-manifest.json');
    writeFileSync(
      join(workspace, 'inputs/document-manifest.json'),
      JSON.stringify({ ...manifest, taskId: 'another-task' }),
    );
    expect(inspectStakeholderWorkspace(workspace).errors).toContain(
      'document manifest task identity mismatch',
    );
  });

  it('rejects catalog drift and invalid saved requests', () => {
    const request = sponsorExample();
    const root = newRoot();
    const result = initializeStakeholderWorkspace(request, buildManifest(request.taskId, []), root);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const workspace = result.workspacePath;
    const snapshot = read(workspace, 'coverage/field-lookup.json');
    writeFileSync(
      join(workspace, 'coverage/field-lookup.json'),
      JSON.stringify({ ...snapshot, version: snapshot.version + 1 }),
    );
    const drift = inspectStakeholderWorkspace(workspace);
    expect(drift.valid).toBe(false);
    expect(drift.errors[0]).toMatch(/loaded PB-005 catalog/);
    writeFileSync(
      join(workspace, 'inputs/research-request.json'),
      JSON.stringify({ ...request, requestedFieldIds: ['parcel.typo'] }),
    );
    expect(inspectStakeholderWorkspace(workspace).valid).toBe(false);
  });

  it('never accepts this layout in the research-engine-1 inspector', () => {
    const request = sponsorExample();
    const root = newRoot();
    const result = initializeStakeholderWorkspace(request, buildManifest(request.taskId, []), root);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // No migration and no cross-format reads, in either direction.
    expect(inspectResearchWorkspace(result.workspacePath).valid).toBe(false);
  });
});
