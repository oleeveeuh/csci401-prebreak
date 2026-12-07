/**
 * The lead scripts refuse to run a dist/ that is missing or older than
 * src/ (scripts/dist-freshness.mjs). Temp directories only; the scripts
 * are copied into a throwaway project so no real build is needed.
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
// @ts-expect-error The script helper is plain ESM with no types.
import { distStaleness } from '../../scripts/dist-freshness.mjs';
import { tempRoots } from '../helpers/lead-fixtures.js';

const roots = tempRoots('dist-fresh-');
const ENTRY = 'dist/orchestration/lead-command.js';
const check = distStaleness as (root: string, entries: string[]) => string | null;

/** A throwaway project: src/ with one file, and optionally a built entry. */
function project(options: { built?: boolean; srcAt?: number; distAt?: number } = {}): string {
  const root = roots.newRoot();
  mkdirSync(join(root, 'src/orchestration'), { recursive: true });
  const source = join(root, 'src/orchestration/lead-command.ts');
  writeFileSync(source, 'export {};\n');
  if (options.srcAt !== undefined) utimesSync(source, options.srcAt, options.srcAt);
  if (options.built !== false) {
    mkdirSync(join(root, 'dist/orchestration'), { recursive: true });
    const built = join(root, ENTRY);
    writeFileSync(built, 'export {};\n');
    if (options.distAt !== undefined) utimesSync(built, options.distAt, options.distAt);
  }
  return root;
}

describe('dist freshness', () => {
  it('passes a build newer than every source file', () => {
    expect(check(project({ srcAt: 1_000, distAt: 2_000 }), [ENTRY])).toBeNull();
  });

  it('refuses a missing build with the command that fixes it', () => {
    expect(check(project({ built: false }), [ENTRY])).toMatch(
      /dist\/orchestration\/lead-command\.js is missing: run `corepack pnpm build` first/,
    );
  });

  it('refuses a build older than any source file, naming it', () => {
    const root = project({ srcAt: 2_000, distAt: 1_000 });
    const nested = join(root, 'src/tools/deep');
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, 'newer.ts'), 'export {};\n');
    utimesSync(join(nested, 'newer.ts'), 3_000, 3_000);
    expect(check(root, [ENTRY])).toMatch(
      /out of date: src\/tools\/deep\/newer\.ts is newer than dist\/orchestration\/lead-command\.js; run `corepack pnpm build`/,
    );
  });

  it.each(['run-lead-research.mjs', 'run-lead-follow-up.mjs', 'lead-supply-document.mjs'])(
    '%s refuses before importing dist/ when the build is missing or stale',
    (script) => {
      for (const options of [{ built: false }, { srcAt: 2_000, distAt: 1_000 }]) {
        const root = project(options);
        mkdirSync(join(root, 'scripts'), { recursive: true });
        copyFileSync(resolve('scripts', script), join(root, 'scripts', script));
        copyFileSync(
          resolve('scripts/dist-freshness.mjs'),
          join(root, 'scripts/dist-freshness.mjs'),
        );
        const env = { ...process.env };
        delete env['ANTHROPIC_API_KEY'];
        const child = spawnSync(process.execPath, [join(root, 'scripts', script), root], {
          encoding: 'utf8',
          env,
          timeout: 60_000,
        });
        expect(child.status).toBe(2);
        expect(child.stderr).toMatch(/(is missing|out of date).*run `corepack pnpm build` first/);
        expect(child.stderr).not.toContain('ERR_MODULE_NOT_FOUND');
      }
    },
  );
});
