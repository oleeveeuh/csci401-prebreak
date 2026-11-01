/** Shared filesystem boundary for derived artifacts in stakeholder-research-1. */
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { InputBundleRelativePath, parseResearchRequest } from '../schemas/research-request.js';
import { DocumentManifest } from '../schemas/document-manifest.js';
import {
  inspectStakeholderWorkspace,
  REQUIRED_STAKEHOLDER_WORKSPACE_FILES,
} from './stakeholder-workspace.js';

export const MAX_ARTIFACT_BYTES = 16 * 1024 * 1024;

/** Sorted object keys; array order is meaningful. Rejects non-JSON values. */
export function canonicalJson(value: unknown): string {
  type JsonValue = z.infer<ReturnType<typeof z.json>>;
  const sort = (item: JsonValue): JsonValue => {
    if (Array.isArray(item)) return item.map(sort);
    if (item !== null && typeof item === 'object') {
      return Object.fromEntries(
        Object.keys(item)
          .sort()
          .map((key) => [key, sort(item[key]!)]),
      );
    }
    return item;
  };
  return `${JSON.stringify(sort(z.json().parse(value)), null, 2)}\n`;
}

export const artifactHash = (bytes: string | Buffer): string =>
  createHash('sha256').update(bytes).digest('hex');

/** Reject links/junctions below a caller-controlled real root, including dangling links. */
export function artifactPath(root: string, relativePath: string, createParents = false): string {
  InputBundleRelativePath.parse(relativePath);
  if (!isAbsolute(root) || root.split(/[\\/]/).includes('..'))
    throw new Error('root must be absolute without traversal');
  let current = realpathSync(root);
  if (!lstatSync(current).isDirectory()) throw new Error('root is not a directory');
  const parts = relativePath.split('/');
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (index === parts.length - 1) return current;
      if (!createParents) throw error;
      try {
        mkdirSync(current);
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') throw cause;
      }
      stat = lstatSync(current);
    }
    if (stat.isSymbolicLink())
      throw new Error('artifact path contains a symbolic link or junction');
    if (index < parts.length - 1 && !stat.isDirectory())
      throw new Error('artifact parent is not a directory');
  }
  return current;
}

/** Reads at most limit+1 bytes through one descriptor; refuses special files. */
export function readArtifactBytes(root: string, path: string, limit = MAX_ARTIFACT_BYTES): Buffer {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('invalid byte limit');
  const file = artifactPath(root, path);
  if (!lstatSync(file).isFile()) throw new Error('artifact is not a regular file');
  const fd = openSync(file, 'r');
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit)
      throw new Error('artifact exceeds byte limit or is not a file');
    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      const chunk = Buffer.alloc(Math.min(65536, limit + 1 - total));
      const count = readSync(fd, chunk, 0, chunk.length, null);
      if (!count) return Buffer.concat(chunks);
      total += count;
      if (total > limit) throw new Error('artifact exceeds byte limit');
      chunks.push(chunk.subarray(0, count));
    }
  } finally {
    closeSync(fd);
  }
}

export const readArtifactJson = (root: string, path: string): unknown =>
  JSON.parse(readArtifactBytes(root, path).toString('utf8'));

/** Validate saved intake before a feature reads or writes derived state. */
export function readTaskContext(workspacePath: string, taskId: string) {
  const root = realpathSync(resolve(workspacePath));
  for (const file of REQUIRED_STAKEHOLDER_WORKSPACE_FILES) readArtifactBytes(root, file);
  const inspection = inspectStakeholderWorkspace(root);
  if (!inspection.valid || inspection.taskId !== taskId)
    throw new Error('invalid stakeholder workspace or task mismatch');
  const request = parseResearchRequest(readArtifactJson(root, 'inputs/research-request.json'));
  const manifest = DocumentManifest.parse(readArtifactJson(root, 'inputs/document-manifest.json'));
  if (
    manifest.entries.length !== request.documents.length ||
    manifest.entries.some((entry, i) => {
      const doc = request.documents[i]!;
      return (
        entry.documentId !== doc.id ||
        entry.displayName !== doc.name ||
        entry.originalPath !== doc.path ||
        entry.normalizedPath !== doc.path
      );
    })
  )
    throw new Error('saved manifest does not match request');
  return { root, request, manifest };
}

/** Flush a private file then publish with an exclusive hard link; never overwrite. */
export function publishArtifact(root: string, path: string, bytes: string): string {
  if (Buffer.byteLength(bytes) > MAX_ARTIFACT_BYTES) throw new Error('artifact exceeds byte limit');
  const target = artifactPath(root, path, true);
  const tempRelative = `${path}.${randomUUID()}.tmp`;
  const temp = artifactPath(root, tempRelative);
  const fd = openSync(temp, 'wx');
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    try {
      linkSync(temp, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (readArtifactBytes(root, path).toString('utf8') !== bytes)
        throw new Error('artifact identity collision', { cause: error });
    }
  } finally {
    unlinkSync(temp);
  }
  return target;
}

/**
 * Existence probe for a validated artifact path: false only when the path
 * does not exist (ENOENT); any other failure — a symlink, a non-directory
 * parent, EACCES — fails loudly, because treating it as "absent" would
 * misreport repeat/resume state. Walks path components without reading
 * artifact data.
 *
 * The walk itself cannot decide existence: `artifactPath` is also a path
 * COMPUTATION helper and returns for a missing final component instead of
 * throwing, so the probed file is lstat'ed here. Without that, a missing
 * file under an existing directory (any second publish into a stage
 * directory) would be misreported as an existing repeat.
 */
export function artifactExists(root: string, relativePath: string): boolean {
  try {
    const path = artifactPath(root, relativePath);
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Content-addressed publication with a repetition probe: reports whether an
 * artifact at this path already existed, so repeat-safe callers share one
 * read-before-publish implementation instead of copying it per stage. The
 * probe is an existence check, not a data read; publishArtifact's own
 * EEXIST byte comparison still guards identity.
 */
export function publishArtifactOnce(
  root: string,
  relativePath: string,
  bytes: string,
): { path: string; repeated: boolean } {
  const repeated = artifactExists(root, relativePath);
  return { path: publishArtifact(root, relativePath, bytes), repeated };
}

/**
 * Shared verified read for content-addressed artifacts: the path must match
 * the stage's pattern (whose first capture group is the content hash), the
 * stored bytes must hash to it, and the parsed JSON must satisfy the stage
 * schema. Each reader adds its own task/baseline binding checks on top.
 */
export function readHashBoundArtifact<T extends z.ZodTypeAny>(
  root: string,
  relativePath: string,
  pattern: RegExp,
  schema: T,
): z.infer<T> {
  const match = pattern.exec(relativePath);
  if (!match) throw new Error('invalid artifact path');
  const bytes = readArtifactBytes(root, relativePath);
  if (artifactHash(bytes) !== match[1]) throw new Error('artifact hash mismatch');
  return schema.parse(JSON.parse(bytes.toString('utf8')));
}

/** Stable one-line rendering of an unknown thrown value for artifact reasons. */
export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
