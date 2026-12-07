/**
 * PB-074: beginning a Lead run from a request file. The workspace creator
 * (createLeadWorkspaceFromRequest) and the CLI's --request mode, driven
 * offline: the spawn tests run the real script, which needs no key and
 * sends nothing on a dry run.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  createLeadWorkspaceFromRequest,
  planLeadDryRun,
} from '../../src/orchestration/lead-command.js';
import { inspectStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import { DocumentManifest } from '../../src/schemas/document-manifest.js';
import { loadEvaluationCase } from '../../src/evaluation/run-case.js';
import { tempRoots } from '../helpers/lead-fixtures.js';

const roots = tempRoots('pb074-');
afterEach(() => roots.cleanupRoots());

const TASK_ID = 'pb074-start';
const FIELDS = ['parcel.apn', 'land_use.base_zoning_name'];
const SUBJECT = {
  apn: '0123-456-789',
  address: '100 North Main Street, Example, CA 90000',
  jurisdiction: 'City of Example',
  county: 'Example County',
  state: 'CA',
};

/** A request file, written alone or beside documents in the bundle. */
function writeRequest(dir: string, documents: unknown[] = []): string {
  const request = {
    version: 1,
    taskId: TASK_ID,
    objective: 'PB-074 request-file start',
    subject: SUBJECT,
    projectContext: {},
    requestedFieldIds: FIELDS,
    existingFindings: [],
    documents,
  };
  const path = join(dir, 'request.json');
  writeFileSync(path, JSON.stringify(request, null, 2), 'utf8');
  return path;
}

describe('PB-074: a workspace from a request file', () => {
  it('with no documents and no bundle, creates the workspace the Lead owns, and the dry run prints its plan', () => {
    const root = roots.newRoot();
    const requestPath = writeRequest(root);
    const created = createLeadWorkspaceFromRequest({
      requestPath,
      workspaceRoot: root,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const expected = join(root, `task-${createHash('sha256').update(TASK_ID).digest('hex')}`);
    expect(created.workspacePath).toBe(expected);
    expect(created.taskId).toBe(TASK_ID);
    expect(inspectStakeholderWorkspace(created.workspacePath).valid).toBe(true);
    const manifest = DocumentManifest.parse(
      JSON.parse(
        readFileSync(join(created.workspacePath, 'inputs/document-manifest.json'), 'utf8'),
      ),
    );
    expect(manifest.entries).toHaveLength(0);

    // The dry run reads the created workspace and prints its plan.
    const plan = planLeadDryRun(created.workspacePath);
    expect(plan.lines[0]).toContain(`task ${TASK_ID}`);
    expect(plan.lines.join('\n')).toContain('Nothing was sent');
    expect(plan.planned.map((launch) => launch.fieldId)).toEqual(FIELDS);
  });

  it('refuses a second creation over the existing workspace', () => {
    const root = roots.newRoot();
    const requestPath = writeRequest(root);
    const first = createLeadWorkspaceFromRequest({ requestPath, workspaceRoot: root });
    expect(first.ok).toBe(true);
    const second = createLeadWorkspaceFromRequest({ requestPath, workspaceRoot: root });
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.message).toContain('already exists');
  });

  it('resolves the request documents against the bundle', () => {
    const root = roots.newRoot();
    const bundle = roots.newRoot();
    writeFileSync(join(bundle, 'notes.md'), 'Pre-run notes.', 'utf8');
    const requestPath = writeRequest(root, [{ id: 'notes', name: 'notes', path: 'notes.md' }]);
    const created = createLeadWorkspaceFromRequest({
      requestPath,
      workspaceRoot: root,
      bundleRoot: bundle,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const manifest = DocumentManifest.parse(
      JSON.parse(
        readFileSync(join(created.workspacePath, 'inputs/document-manifest.json'), 'utf8'),
      ),
    );
    expect(manifest.entries).toHaveLength(1);
    expect(manifest.entries[0]).toMatchObject({ documentId: 'notes', status: 'available' });
  });

  it('a request with documents and no usable bundle fails without creating anything', () => {
    const root = roots.newRoot();
    const requestPath = writeRequest(root, [{ id: 'notes', name: 'notes', path: 'notes.md' }]);
    const created = createLeadWorkspaceFromRequest({
      requestPath,
      workspaceRoot: root,
      bundleRoot: join(root, 'missing'),
    });
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.message).toContain('document manifest failed');
    expect(
      existsSync(join(root, `task-${createHash('sha256').update(TASK_ID).digest('hex')}`)),
    ).toBe(false);
  });

  it('an unreadable or invalid request file fails with the reason', () => {
    const root = roots.newRoot();
    expect(
      createLeadWorkspaceFromRequest({
        requestPath: join(root, 'absent.json'),
        workspaceRoot: root,
      }).ok,
    ).toBe(false);
    const bad = join(root, 'bad.json');
    writeFileSync(bad, JSON.stringify({ version: 1, taskId: 'x' }), 'utf8');
    const result = createLeadWorkspaceFromRequest({ requestPath: bad, workspaceRoot: root });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain('not a valid research request');
  });
});

describe('PB-074: the CLI begins from a request file', () => {
  // The script imports the built dist/; CI tests before it builds, so the
  // spawn tests run only when a build is present (the PB-069 convention).
  const HAS_BUILD = existsSync(resolve('dist/orchestration/lead-command.js'));
  it.skipIf(!HAS_BUILD)(
    'creates the workspace and prints the plan; a second run refuses to overwrite',
    () => {
      const root = roots.newRoot();
      const requestPath = writeRequest(root);
      const env = { ...process.env };
      delete env['ANTHROPIC_API_KEY'];
      const first = spawnSync(
        process.execPath,
        [resolve('scripts/run-lead-research.mjs'), root, '--request', requestPath, '--dry-run'],
        { encoding: 'utf8', env, timeout: 120_000 },
      );
      expect(first.status).toBe(0);
      expect(first.stdout).toContain(`task ${TASK_ID}`);
      expect(first.stdout).toContain('Nothing was sent');
      expect(first.stdout).toContain(FIELDS[0]!);
      expect(
        existsSync(join(root, `task-${createHash('sha256').update(TASK_ID).digest('hex')}`)),
      ).toBe(true);

      const second = spawnSync(
        process.execPath,
        [resolve('scripts/run-lead-research.mjs'), root, '--request', requestPath, '--dry-run'],
        { encoding: 'utf8', env, timeout: 120_000 },
      );
      expect(second.status).toBe(2);
      expect(second.stderr).toContain('already exists');
    },
  );

  it.skipIf(!HAS_BUILD)(
    'review fix: a live run refused for its authorization, date, or key creates no workspace',
    () => {
      const created = (root: string) =>
        existsSync(join(root, `task-${createHash('sha256').update(TASK_ID).digest('hex')}`));
      const env = { ...process.env, ANTHROPIC_API_KEY: '' };
      const run = (root: string, authorization: string, extra: string[] = []) =>
        spawnSync(
          process.execPath,
          [
            resolve('scripts/run-lead-research.mjs'),
            root,
            '--request',
            writeRequest(root),
            '--authorization',
            authorization,
            ...extra,
          ],
          { encoding: 'utf8', env, timeout: 120_000 },
        );
      const authorizationFile = (root: string, body: unknown) => {
        const path = join(root, 'authorization.json');
        writeFileSync(path, typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
        return path;
      };
      const valid = {
        ceilingUsd: 1,
        maxRequests: 20,
        authorizedBy: 'test',
        date: '2026-12-01',
      };

      // An authorization that does not parse.
      const unparsed = roots.newRoot();
      const first = run(unparsed, authorizationFile(unparsed, '{"ceilingUsd":'));
      expect(first.status).toBe(2);
      expect(first.stderr).toContain('the authorization does not parse');
      expect(created(unparsed)).toBe(false);

      // An authorization dated another day.
      const misdated = roots.newRoot();
      const second = run(misdated, authorizationFile(misdated, valid), [
        '--decided-on',
        '2026-12-02',
      ]);
      expect(second.status).toBe(2);
      expect(second.stderr).toContain('is dated 2026-12-01 but the run date is 2026-12-02');
      expect(created(misdated)).toBe(false);

      // No key. Skipped where a local .env could supply one, so this test
      // can never start a live run.
      if (!existsSync(resolve('.env'))) {
        const keyless = roots.newRoot();
        const third = run(keyless, authorizationFile(keyless, valid), [
          '--decided-on',
          '2026-12-01',
        ]);
        expect(third.status).toBe(2);
        expect(third.stderr).toContain('needs ANTHROPIC_API_KEY');
        expect(created(keyless)).toBe(false);
      }
    },
  );

  it.skipIf(!HAS_BUILD)('a missing root or request file is refused before anything runs', () => {
    const root = roots.newRoot();
    const env = { ...process.env };
    delete env['ANTHROPIC_API_KEY'];
    const missingRoot = spawnSync(
      process.execPath,
      [
        resolve('scripts/run-lead-research.mjs'),
        join(root, 'absent'),
        '--request',
        join(root, 'request.json'),
        '--dry-run',
      ],
      { encoding: 'utf8', env, timeout: 120_000 },
    );
    expect(missingRoot.status).toBe(2);
    expect(missingRoot.stderr).toContain('workspace root');

    mkdirSync(root, { recursive: true });
    const missingRequest = spawnSync(
      process.execPath,
      [
        resolve('scripts/run-lead-research.mjs'),
        root,
        '--request',
        join(root, 'absent.json'),
        '--dry-run',
      ],
      { encoding: 'utf8', env, timeout: 120_000 },
    );
    expect(missingRequest.status).toBe(2);
    expect(missingRequest.stderr).toContain('request file');
  });
});

describe('PB-074: the evaluation case is untouched', () => {
  it('still loads exactly the four Sanger requests', () => {
    const loaded = loadEvaluationCase(resolve('examples/evaluation/sanger-run-01'));
    expect(loaded.requests.map((request) => request.file)).toEqual([
      'request-p1.json',
      'request-p2.json',
      'request-p3.json',
      'request-site.json',
    ]);
  });
});
