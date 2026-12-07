/**
 * The lead scripts run the compiled `dist/`, which is gitignored and is not
 * rebuilt by anything else, so after a pull or an edit it can silently run
 * yesterday's code. Before importing anything from `dist/`, a script asks
 * `distStaleness` whether the build is missing or older than the source,
 * and refuses with the fix (`corepack pnpm build`) when it is.
 *
 * The rule: every dist entry the script imports must exist, and none may be
 * older than the newest file under `src/`. `tsc -p tsconfig.build.json` is
 * not incremental, so a build rewrites every output and a fresh build
 * always passes. (A check in the script itself, rather than a `pre*`
 * package script, also covers `node scripts/...` run directly.)
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import console from 'node:console';
import process from 'node:process';

/** The newest file under `dir` (recursively): its path and mtime. */
function newestFile(dir) {
  let newest = { path: undefined, mtimeMs: 0 };
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      const inner = newestFile(path);
      if (inner.mtimeMs > newest.mtimeMs) newest = inner;
    } else if (entry.isFile()) {
      const mtimeMs = statSync(path).mtimeMs;
      if (mtimeMs > newest.mtimeMs) newest = { path, mtimeMs };
    }
  }
  return newest;
}

/**
 * Why `dist/` cannot be trusted for these entries, or null when it can.
 * `entries` are paths relative to `projectRoot` (e.g.
 * `dist/orchestration/lead-command.js`).
 */
export function distStaleness(projectRoot, entries) {
  const fix = 'run `corepack pnpm build` first; nothing was run';
  for (const entry of entries) {
    if (!existsSync(join(projectRoot, entry))) return `${entry} is missing: ${fix}`;
  }
  const source = newestFile(join(projectRoot, 'src'));
  if (source.path === undefined) return null;
  for (const entry of entries) {
    if (statSync(join(projectRoot, entry)).mtimeMs < source.mtimeMs) {
      return (
        `the build is out of date: ${relative(projectRoot, source.path)} is newer than ` +
        `${entry}; ${fix}`
      );
    }
  }
  return null;
}

/** Refuse (exit 2) when `dist/` is missing or stale for these entries. */
export function requireFreshDist(projectRoot, entries) {
  const problem = distStaleness(projectRoot, entries);
  if (problem !== null) {
    console.error(problem);
    process.exit(2);
  }
}
