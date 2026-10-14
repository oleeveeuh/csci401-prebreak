import { afterEach, describe, expect, it } from 'vitest';
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  artifactPath,
  canonicalJson,
  publishArtifact,
  readArtifactBytes,
  readTaskContext,
} from '../../src/orchestration/task-artifacts.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import { sponsorContractPath } from '../../src/schemas/field-catalog.js';
const roots: string[] = [];
const root = () => {
  const value = mkdtempSync(join(tmpdir(), 'prebreak-artifacts-'));
  roots.push(value);
  return value;
};
afterEach(() => {
  for (const value of roots.splice(0)) rmSync(value, { recursive: true, force: true });
});
describe('shared task artifact boundary', () => {
  it('publishes whole immutable bytes; retries are identical and collisions preserve originals', () => {
    const dir = root();
    const content = canonicalJson({ b: 2, a: 1 });
    const path = publishArtifact(dir, 'output/result.json', content);
    expect(readFileSync(path, 'utf8')).toBe(canonicalJson({ a: 1, b: 2 }));
    expect(publishArtifact(dir, 'output/result.json', content)).toBe(path);
    expect(() => publishArtifact(dir, 'output/result.json', '{}')).toThrow('collision');
    expect(readFileSync(path, 'utf8')).toBe(content);
    expect(readdirSync(join(dir, 'output'))).toEqual(['result.json']);
  });
  it('rejects traversal, Windows aliases, parent junctions and oversized reads', () => {
    const dir = root();
    const outside = root();
    for (const path of ['../escape', 'CON.txt', 'x./file', 'C:/escape'])
      expect(() => artifactPath(dir, path, true)).toThrow();
    symlinkSync(outside, join(dir, 'linked'), 'junction');
    expect(() => publishArtifact(dir, 'linked/result.json', '{}')).toThrow('symbolic');
    expect(readdirSync(outside)).toEqual([]);
    writeFileSync(join(dir, 'large'), '1234');
    expect(() => readArtifactBytes(dir, 'large', 3)).toThrow('limit');
  });
  it('checks saved task identity and manifest pairing, preserving snapshots', () => {
    const request = JSON.parse(readFileSync(sponsorContractPath('input.example.json'), 'utf8'));
    request.documents = [];
    const result = initializeStakeholderWorkspace(
      request,
      {
        taskId: request.taskId,
        pathBase: 'caller-input-bundle',
        entries: [],
        createdAt: '2026-10-14T00:00:00.000Z',
      },
      root(),
    );
    if (!result.ok) throw new Error(JSON.stringify(result));
    expect(readTaskContext(result.workspacePath, request.taskId).request).toEqual(request);
    expect(() => readTaskContext(result.workspacePath, 'another-task')).toThrow('task mismatch');
    writeFileSync(
      join(result.workspacePath, 'inputs/document-manifest.json'),
      JSON.stringify({
        taskId: request.taskId,
        pathBase: 'caller-input-bundle',
        entries: [
          {
            documentId: 'new',
            displayName: 'new',
            originalPath: 'new.txt',
            normalizedPath: 'new.txt',
            status: 'missing',
            reason: 'missing',
          },
        ],
        createdAt: '2026-10-14T00:00:00.000Z',
      }),
    );
    expect(() => readTaskContext(result.workspacePath, request.taskId)).toThrow('manifest');
  });
});
