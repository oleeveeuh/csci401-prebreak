/**
 * read: read one text file from the task's own workspace (PB-063).
 *
 * The workspace-limited read the researcher roles' policies already name.
 * The path must be workspace-relative and resolve INSIDE the workspace root
 * (absolute paths, `..` segments, and symlinks that escape are refused);
 * only regular files within the byte limit, decoded as UTF-8. Binary
 * content is refused, not mangled. Read results are already on disk, so
 * nothing here goes through the capture sink — capture is for what the
 * network tools fetch (PB-064's seam).
 */
import { realpath } from 'node:fs/promises';
import { readFile, stat } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { z } from 'zod';
import type { TypedTool } from '../harness/types.js';

export const ReadInput = z.strictObject({
  /** Workspace-relative path of a text file (documents, snapshots, notes). */
  path: z.string().trim().min(1).max(512),
});
const ReadOutput = z.discriminatedUnion('outcome', [
  z.strictObject({
    outcome: z.literal('read'),
    /** The path as requested (never user content: the workspace's own). */
    path: z.string().min(1),
    byteLength: z.number().int().nonnegative(),
    text: z.string().min(0),
  }),
  z.strictObject({
    outcome: z.literal('refused'),
    reason: z.enum([
      'outside-workspace',
      'not-found',
      'not-a-file',
      'too-large',
      'binary-content',
      'empty-path',
    ]),
    detail: z.string().max(512),
  }),
]);

export interface ReadWorkspaceToolOptions {
  /** Hard cap on one file (default 512 KiB). */
  maxBytes?: number;
}

const looksBinary = (bytes: Uint8Array): boolean => {
  // A NUL byte anywhere is the classic binary tell; UTF-8 text has none.
  // The whole buffer is scanned (files are already size-capped), so a text
  // head over a binary tail cannot be handed to the model (PB-063 review).
  return bytes.includes(0);
};

/** Build the tool bound to one workspace root. Register per run. */
export function makeReadWorkspaceTool(
  workspaceRoot: string,
  options: ReadWorkspaceToolOptions = {},
): TypedTool {
  const maxBytes = options.maxBytes ?? 512_000;
  // The root is compared in its REAL form: temp roots (and mounts) are often
  // reached through a symlink, and a realpath check against a symlinked root
  // would refuse every file (PB-063).
  let realRoot: string | null = null;
  const resolveRoot = async (): Promise<string> =>
    (realRoot ??= await realpath(resolve(workspaceRoot)));
  return {
    name: 'read',
    description:
      "Read one text file from this task's workspace (documents, extracted " +
      'text, snapshots, notes). path is workspace-relative; absolute paths, ' +
      '`..` segments, and paths that escape the workspace are refused, as are ' +
      'binary files and files over the size limit. Returns { outcome: "read", ' +
      'path, byteLength, text } or { outcome: "refused", reason, detail }.',
    mutability: 'read-only',
    inputSchema: ReadInput,
    outputSchema: ReadOutput,
    async execute(raw) {
      const input = ReadInput.parse(raw);
      const requested = input.path;
      if (requested.trim() === '' || resolve(requested) === requested) {
        // An absolute path (or an empty one) is refused before any lookup.
        return ReadOutput.parse({
          outcome: 'refused',
          reason: 'outside-workspace',
          detail: 'the path must be workspace-relative',
        });
      }
      if (requested.split(/[\\/]/).includes('..')) {
        return ReadOutput.parse({
          outcome: 'refused',
          reason: 'outside-workspace',
          detail: '`..` segments are not allowed',
        });
      }
      const root = await resolveRoot();
      const target = resolve(root, requested);
      if (target !== root && !target.startsWith(root + sep)) {
        return ReadOutput.parse({
          outcome: 'refused',
          reason: 'outside-workspace',
          detail: 'the path resolves outside the workspace',
        });
      }
      let real: string | undefined;
      try {
        real = await realpath(target);
      } catch {
        return ReadOutput.parse({ outcome: 'refused', reason: 'not-found', detail: requested });
      }
      // A symlink inside the workspace may still point outside it.
      if (real !== root && !real.startsWith(root + sep)) {
        return ReadOutput.parse({
          outcome: 'refused',
          reason: 'outside-workspace',
          detail: 'the path resolves outside the workspace',
        });
      }
      const info = await stat(real).catch(() => undefined);
      if (info === undefined) {
        return ReadOutput.parse({ outcome: 'refused', reason: 'not-found', detail: requested });
      }
      if (!info.isFile()) {
        return ReadOutput.parse({
          outcome: 'refused',
          reason: 'not-a-file',
          detail: requested,
        });
      }
      if (info.size > maxBytes) {
        return ReadOutput.parse({
          outcome: 'refused',
          reason: 'too-large',
          detail: `${info.size} bytes exceeds the ${maxBytes}-byte limit`,
        });
      }
      const bytes = await readFile(real);
      if (looksBinary(bytes)) {
        return ReadOutput.parse({
          outcome: 'refused',
          reason: 'binary-content',
          detail: requested,
        });
      }
      return ReadOutput.parse({
        outcome: 'read',
        path: requested,
        byteLength: bytes.byteLength,
        text: bytes.toString('utf-8'),
      });
    },
  };
}
