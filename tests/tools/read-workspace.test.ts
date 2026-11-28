/**
 * read: workspace-limited text reading (PB-063). Uses the same temp-root
 * helper as the orchestration tests; nothing leaves the temp directory.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeReadWorkspaceTool } from '../../src/tools/read-workspace.js';

const roots: string[] = [];
afterEach(() => {
  // Temp directories under the OS temp dir; cleanup best-effort.
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function workspace(files: Record<string, string | Uint8Array>): string {
  const root = mkdtempSync(join(tmpdir(), 'pb063-read-'));
  roots.push(root);
  mkdirSync(join(root, 'research'), { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const target = join(root, name);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, content);
  }
  return root;
}

describe('PB-063: read (workspace-limited)', () => {
  it('reads a workspace text file', async () => {
    const root = workspace({
      'research/notes.md': 'The parcel is 0.5 acres.',
      'extraction/snapshot.json': '{"pages":[]}',
    });
    const run = (input: unknown) => makeReadWorkspaceTool(root).execute!(input);
    const result = (await run({ path: 'research/notes.md' })) as {
      outcome: string;
      path: string;
      byteLength: number;
      text: string;
    };
    expect(result.outcome).toBe('read');
    expect(result.path).toBe('research/notes.md');
    // PB-069: one window of numbered lines (`<line>	<text>`).
    expect(result.text).toBe('1\tThe parcel is 0.5 acres.');
    expect(result.byteLength).toBe(24);
  });

  it.each([
    ['a .. segment', '../outside.txt'],
    ['an absolute path', '/etc/hosts'],
    ['a deep escape', 'research/../../escape.txt'],
  ])('refuses %s', async (_name, path) => {
    const root = workspace({ 'research/keep.txt': 'x' });
    writeFileSync(join(root, '..', 'escape.txt'), 'outside');
    const run = (input: unknown) => makeReadWorkspaceTool(root).execute!(input);
    const result = (await run({ path })) as { outcome: string; reason: string };
    expect(result.outcome).toBe('refused');
    expect(result.reason).toBe('outside-workspace');
  });

  it('refuses a symlink that escapes the workspace', async () => {
    const root = workspace({ 'research/keep.txt': 'x' });
    writeFileSync(join(root, '..', 'secret.txt'), 'outside the workspace');
    symlinkSync(join(root, '..', 'secret.txt'), join(root, 'research', 'leak.txt'));
    const run = (input: unknown) => makeReadWorkspaceTool(root).execute!(input);
    const result = (await run({ path: 'research/leak.txt' })) as {
      outcome: string;
      reason: string;
    };
    expect(result).toMatchObject({ outcome: 'refused', reason: 'outside-workspace' });
  });

  it('refuses a file whose binary tail sits beyond the head scan', async () => {
    const head = 'Plaintext preamble. '.repeat(600); // ~12 KB of clean text
    const bytes = new TextEncoder().encode(head);
    const withNul = new Uint8Array(bytes.length + 3);
    withNul.set(bytes, 0);
    withNul.set([0x00, 0x01, 0x00], bytes.length);
    const root = workspace({});
    writeFileSync(join(root, 'research', 'tail.bin'), withNul);
    const run = (input: unknown) => makeReadWorkspaceTool(root).execute!(input);
    const result = (await run({ path: 'research/tail.bin' })) as {
      outcome: string;
      reason: string;
    };
    expect(result).toMatchObject({ outcome: 'refused', reason: 'binary-content' });
  });

  it('refuses missing files, directories, oversized files, and binary content', async () => {
    const root = workspace({
      'research/notes.md': 'x'.repeat(3000),
      'research/binary.bin': Uint8Array.from([0x50, 0x4b, 0x00, 0x00, 0x03]),
    });
    mkdirSync(join(root, 'research', 'dir'));
    const tool = makeReadWorkspaceTool(root, { maxBytes: 1000 });
    const run = (input: unknown) => tool.execute!(input);
    const missing = (await run({ path: 'research/nope.md' })) as { reason: string };
    expect(missing.reason).toBe('not-found');
    const dir = (await run({ path: 'research/dir' })) as { reason: string };
    expect(dir.reason).toBe('not-a-file');
    const oversized = (await run({ path: 'research/notes.md' })) as { reason: string };
    expect(oversized.reason).toBe('too-large');
    const binary = (await run({ path: 'research/binary.bin' })) as { reason: string };
    expect(binary.reason).toBe('binary-content');
  });
});
