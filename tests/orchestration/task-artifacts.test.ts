/**
 * Shared artifact-boundary tests: the existence probe behind every stage's
 * repeat detection. Credential-free and filesystem-free beyond a temp dir.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { artifactExists } from '../../src/orchestration/task-artifacts.js';

const roots: string[] = [];
const newRoot = () => {
  const dir = mkdtempSync(join(tmpdir(), 'prebreak-artifacts-'));
  roots.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('artifactExists', () => {
  it('reports false for a missing file whose parent directory exists', () => {
    const root = newRoot();
    mkdirSync(join(root, 'research', 'site-parcel-research'), { recursive: true });
    // This is the shape of every second publish into a stage directory: the
    // directory exists, the content-addressed file does not. The probe must
    // not misreport it as an existing repeat.
    expect(artifactExists(root, 'research/site-parcel-research/site-parcel-abc.json')).toBe(
      false,
    );
  });

  it('reports true for an existing file and false for a missing parent directory', () => {
    const root = newRoot();
    mkdirSync(join(root, 'research'));
    writeFileSync(join(root, 'research', 'a.json'), '{}');
    expect(artifactExists(root, 'research/a.json')).toBe(true);
    expect(artifactExists(root, 'research/missing/b.json')).toBe(false);
  });
});
