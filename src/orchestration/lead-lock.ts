/**
 * PB-016/PB-018: the workspace lock held for one Lead call (`runLeadStep` or
 * `retryField`), so two calls cannot interleave.
 *
 * A call that crashes leaves its lock behind. PB-018 reclaims such a lock
 * automatically, but only when it is certainly stale: written on this
 * machine by a process that no longer exists. Anything uncertain (another
 * machine, an unreadable lock, a live process) stays locked.
 */
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';

export const LEAD_LOCK_FILE = 'plan/lead.lock';

interface LockContent {
  pid: number;
  hostname: string;
  at: string;
}

export type LockResult =
  | { ok: true; release: () => void; reclaimed?: LockContent }
  | { ok: false; code: 'locked' | 'write-failed'; message: string };

const describeCause = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

/** Whether a process with this id exists. EPERM means it exists but belongs to another user. */
export function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readLock(path: string): LockContent | undefined {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as Partial<LockContent>;
    if (
      typeof value.pid === 'number' &&
      Number.isInteger(value.pid) &&
      value.pid > 0 &&
      typeof value.hostname === 'string' &&
      typeof value.at === 'string'
    ) {
      return { pid: value.pid, hostname: value.hostname, at: value.at };
    }
  } catch {
    // Unreadable or partly written: treated as held.
  }
  return undefined;
}

function tryCreate(path: string, now: () => Date): 'created' | 'exists' | Error {
  const content: LockContent = { pid: process.pid, hostname: hostname(), at: now().toISOString() };
  try {
    writeFileSync(path, `${JSON.stringify(content)}\n`, { flag: 'wx' });
    return 'created';
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'EEXIST') return 'exists';
    return cause instanceof Error ? cause : new Error(String(cause));
  }
}

/** Take the workspace lock, reclaiming it if the process that left it is gone. */
export function acquireLeadLock(
  workspacePath: string,
  now: () => Date = () => new Date(),
): LockResult {
  const path = join(workspacePath, LEAD_LOCK_FILE);
  const release = () => rmSync(path, { force: true });
  let created = tryCreate(path, now);
  let reclaimed: LockContent | undefined;
  if (created === 'exists') {
    const holder = readLock(path);
    const stale =
      holder !== undefined &&
      holder.hostname === hostname() &&
      holder.pid !== process.pid &&
      !processExists(holder.pid);
    if (!stale) {
      return {
        ok: false,
        code: 'locked',
        message:
          holder === undefined
            ? 'another Lead call holds the workspace lock (its lock file cannot be read)'
            : `another Lead call holds the workspace lock (process ${holder.pid} on ${holder.hostname}, since ${holder.at})`,
      };
    }
    rmSync(path, { force: true });
    created = tryCreate(path, now);
    // Another call may have reclaimed it first; then it is held.
    if (created === 'exists') {
      return { ok: false, code: 'locked', message: 'another Lead call reclaimed the lock first' };
    }
    reclaimed = holder;
  }
  if (created instanceof Error) {
    return {
      ok: false,
      code: 'write-failed',
      message: `cannot create the lock: ${describeCause(created)}`,
    };
  }
  return reclaimed === undefined ? { ok: true, release } : { ok: true, release, reclaimed };
}
