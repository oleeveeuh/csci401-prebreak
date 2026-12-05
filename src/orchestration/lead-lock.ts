/**
 * PB-016/PB-018: the workspace lock held for one Lead call (`runLeadStep` or
 * `retryField`), so two calls cannot interleave.
 *
 * A call that crashes leaves its lock behind. PB-018 reclaims such a lock
 * automatically, but only when it is certainly stale: written on this
 * machine by a process that no longer exists. Anything uncertain (another
 * machine, an unreadable lock, a live process) stays locked.
 *
 * Reclaiming is serialized (code review fix). Two calls that both found the
 * same stale lock used to both delete and recreate it: the second deleted
 * the first one's fresh lock, and both ran. Now a call reclaims only while
 * holding `plan/lead.lock.reclaim` (exclusive create), and only if the lock
 * still holds exactly the stale content it inspected. A release removes the
 * lock only while it is still this call's own.
 */
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';

export const LEAD_LOCK_FILE = 'plan/lead.lock';
/** Held only while a stale lock is being replaced. */
export const LEAD_LOCK_RECLAIM_FILE = 'plan/lead.lock.reclaim';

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

const sameLock = (a: LockContent | undefined, b: LockContent): boolean =>
  a !== undefined && a.pid === b.pid && a.hostname === b.hostname && a.at === b.at;

function tryCreate(path: string, content: LockContent): 'created' | 'exists' | Error {
  try {
    writeFileSync(path, `${JSON.stringify(content)}\n`, { flag: 'wx' });
    return 'created';
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'EEXIST') return 'exists';
    return cause instanceof Error ? cause : new Error(String(cause));
  }
}

/** Test seam: runs after a stale lock is judged stale, before it is replaced. */
export interface LeadLockHooks {
  afterStaleCheck?: () => void;
}

/** Take the workspace lock, reclaiming it if the process that left it is gone. */
export function acquireLeadLock(
  workspacePath: string,
  now: () => Date = () => new Date(),
  hooks: LeadLockHooks = {},
): LockResult {
  const path = join(workspacePath, LEAD_LOCK_FILE);
  const mine: LockContent = { pid: process.pid, hostname: hostname(), at: now().toISOString() };
  // Remove the lock only while it is still ours: a release must never
  // delete a lock another call took after ours was lost.
  const release = () => {
    if (sameLock(readLock(path), mine)) rmSync(path, { force: true });
  };
  let created = tryCreate(path, mine);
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
    hooks.afterStaleCheck?.();
    const replaced = replaceStaleLock(workspacePath, path, holder, mine);
    if (replaced !== 'created') return replaced;
    created = 'created';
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

/**
 * Replace a stale lock under the reclaim mutex, and only if the lock file
 * still holds the stale content that was inspected. Another call that got
 * there first has replaced it with its own (live) lock, which is held.
 */
function replaceStaleLock(
  workspacePath: string,
  path: string,
  stale: LockContent,
  mine: LockContent,
): 'created' | Extract<LockResult, { ok: false }> {
  const mutexPath = join(workspacePath, LEAD_LOCK_RECLAIM_FILE);
  const mutex = tryCreate(mutexPath, mine);
  if (mutex === 'exists') {
    return {
      ok: false,
      code: 'locked',
      message: `another Lead call is reclaiming the stale lock; if no call is running, a crash left ${LEAD_LOCK_RECLAIM_FILE} behind: remove it and retry`,
    };
  }
  if (mutex instanceof Error) {
    return {
      ok: false,
      code: 'write-failed',
      message: `cannot create the reclaim lock: ${describeCause(mutex)}`,
    };
  }
  try {
    if (!sameLock(readLock(path), stale)) {
      return { ok: false, code: 'locked', message: 'another Lead call reclaimed the lock first' };
    }
    rmSync(path, { force: true });
    const created = tryCreate(path, mine);
    if (created === 'created') return 'created';
    return created === 'exists'
      ? { ok: false, code: 'locked', message: 'another Lead call took the lock first' }
      : {
          ok: false,
          code: 'write-failed',
          message: `cannot create the lock: ${describeCause(created)}`,
        };
  } finally {
    rmSync(mutexPath, { force: true });
  }
}
