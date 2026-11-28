/**
 * PB-061: the evaluation runner's console metrics and exit codes.
 *
 * The formatter tests run everywhere. The child-process tests run the real
 * script (scripts/run-evaluation-case.mjs) on a dry run, so they need the
 * compiled build in dist/ and are skipped without it (CI runs the tests
 * before `build`). They blank the Langfuse keys, so nothing reaches a network.
 * The Windows exit-time crash PB-061 fixed cannot show on Linux; these tests
 * guard the exit codes and the metrics line.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM
import { formatMetric } from '../../scripts/evaluation-console.mjs';
import { tempRoots } from '../helpers/lead-fixtures.js';

const SCRIPT = resolve('scripts/run-evaluation-case.mjs');
const HAS_BUILD = existsSync(resolve('dist/evaluation/run-case.js'));
// The run record requires a hex commit hash; a fixed one skips `git rev-parse`.
const GIT_HEAD = '0000000';

const roots = tempRoots('pb061-runner-');
afterEach(roots.cleanupRoots);

describe('PB-061 console metrics', () => {
  it('prints failedFieldIds as the IDs it holds, or none', () => {
    expect(formatMetric([])).toBe('none');
    expect(formatMetric(['standards.min_lot_area'])).toBe('standards.min_lot_area');
    expect(formatMetric(['standards.min_lot_area', 'standards.max_height'])).toBe(
      'standards.min_lot_area, standards.max_height',
    );
  });

  it('prints the other metrics as before', () => {
    expect(formatMetric({ value: 0 })).toBe('0');
    expect(formatMetric({ value: 0.42, floor: true })).toBe('0.42 (floor)');
    expect(formatMetric({ value: 'unavailable', reason: 'dry run' })).toBe('unavailable (dry run)');
  });
});

interface ScriptResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runScript(args: string[]): Promise<ScriptResult> {
  return new Promise((done, failed) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      // Blank keys are not overridden by a local .env, so no export is attempted.
      env: { ...process.env, LANGFUSE_PUBLIC_KEY: '', LANGFUSE_SECRET_KEY: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    child.on('error', failed);
    child.on('close', (code) => done({ code, stdout, stderr }));
  });
}

describe.skipIf(!HAS_BUILD)('PB-061 runner exit codes (child process, needs dist/)', () => {
  it('a completed dry run exits 0 and prints the metrics list', async () => {
    const out = roots.newRoot();
    const result = await runScript(['--out', out, '--git-head', GIT_HEAD]);
    expect(result.stderr).not.toMatch(/Assertion failed/);
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/: completed \(dry-run\)/);
    expect(result.stdout).toMatch(/^ {2}failedFieldIds: none$/m);
    expect(result.stdout).not.toMatch(/: undefined$/m);
    expect(existsSync(join(out, 'sanger-run-01'))).toBe(true);
  }, 120_000);

  it('an unknown case directory is a usage error: exit 2, nothing run', async () => {
    const out = roots.newRoot();
    const result = await runScript([
      '--case',
      join(out, 'no-such-case'),
      '--out',
      out,
      '--git-head',
      GIT_HEAD,
    ]);
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/does not exist/);
    expect(existsSync(join(out, 'sanger-run-01'))).toBe(false);
  }, 60_000);

  it('a live-only flag on a dry run is a usage error: exit 2', async () => {
    const out = roots.newRoot();
    const result = await runScript(['--support-reviewer', '--out', out, '--git-head', GIT_HEAD]);
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/--support-reviewer is a live-mode option/);
  }, 60_000);

  it('a run that throws before a record exists exits 1', async () => {
    const out = roots.newRoot();
    // The record schema rejects a non-hex commit, so the run stops at once.
    const result = await runScript(['--out', out, '--git-head', 'not-a-commit']);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/^run stopped: /m);
    expect(result.stdout).not.toMatch(/^Metrics:$/m);
  }, 60_000);
});
