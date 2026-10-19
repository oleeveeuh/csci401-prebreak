/**
 * Shared write discipline for the typed, area-constrained tools.
 *
 * Every agent-facing write goes through here: the destination area is a
 * module literal, the file name must be one safe path segment (no
 * separators, no traversal, no control characters), the resolved path is
 * re-checked against the workspace root, and the file is created with 'wx'
 * so an existing file is never overwritten. These are the workspace
 * initializer's own guarantees (assertInsideRoot, atomic no-clobber
 * writes), applied at tool scale.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { assertInsideRoot } from '../orchestration/workspace-initializer.js';

/**
 * A single safe filename segment. Rejects separators, traversal segments,
 * control characters, dot names, and Windows-unsafe trailing dots/spaces, so
 * the destination is always `<root>/<literal area>/<this segment>`.
 */
export const SafeFileName = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine(
    (value) =>
      !/[\\/:*?"<>|]/.test(value) &&
      !Array.from(value).some((character) => character.charCodeAt(0) < 32) &&
      value !== '.' &&
      value !== '..' &&
      !value.endsWith('.') &&
      !value.endsWith(' '),
    'must be a single safe filename segment without separators or traversal',
  );
export type SafeFileName = z.infer<typeof SafeFileName>;

/** Why a typed write refused. */
export type ToolWriteFailureReason = 'invalid-filename' | 'exists' | 'io';

/** Error thrown when a typed writer refuses a destination or fails to write. */
export class ToolWriteError extends Error {
  constructor(
    message: string,
    readonly reason: ToolWriteFailureReason,
  ) {
    super(message);
    this.name = 'ToolWriteError';
  }
}

/**
 * Write one JSON document into a fixed workspace area without ever
 * overwriting. `areaSegments` is a literal list such as
 * `['research', 'packets']`; nothing caller-supplied contributes path text
 * except `fileName`, which must pass SafeFileName.
 *
 * @returns the workspace-relative path of the written file.
 * @throws ToolWriteError with reason 'invalid-filename' | 'exists' | 'io'.
 */
export function writeAreaJsonNoOverwrite(
  workspaceRoot: string,
  areaSegments: readonly string[],
  fileName: string,
  value: unknown,
): { path: string } {
  const nameParse = SafeFileName.safeParse(fileName);
  if (!nameParse.success) {
    throw new ToolWriteError(
      `invalid file name ${JSON.stringify(fileName)}: ${nameParse.error.issues[0]?.message ?? 'unsafe segment'}`,
      'invalid-filename',
    );
  }
  const root = resolve(workspaceRoot);
  const target = join(root, ...areaSegments, nameParse.data);
  try {
    // Belt and braces: the segment rules above already pin the shape; this
    // re-checks the resolved path against the root like every other writer.
    assertInsideRoot(root, target);
  } catch (cause) {
    throw new ToolWriteError(cause instanceof Error ? cause.message : String(cause), 'io');
  }
  try {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' });
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      throw new ToolWriteError(
        `${relative(root, target)} already exists; typed writers never overwrite`,
        'exists',
      );
    }
    throw new ToolWriteError(
      `failed to write ${relative(root, target)}: ${cause instanceof Error ? cause.message : String(cause)}`,
      'io',
    );
  }
  return { path: relative(root, target).split(sep).join('/') };
}
