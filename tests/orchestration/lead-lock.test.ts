/**
 * Code review fix: reclaiming a stale Lead lock is serialized, and a release
 * never removes a lock another call holds.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LEAD_LOCK_FILE,
  LEAD_LOCK_RECLAIM_FILE,
  acquireLeadLock,
} from '../../src/orchestration/lead-lock.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'lead-lock-'));
  roots.push(root);
  mkdirSync(join(root, 'plan'));
  return root;
}

/** A process id that existed and has exited. */
function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {
    encoding: 'utf8',
  });
  return Number(child.stdout);
}

function leaveStaleLock(ws: string): { pid: number; hostname: string; at: string } {
  const stale = { pid: deadPid(), hostname: hostname(), at: '2026-12-01T00:00:00.000Z' };
  writeFileSync(join(ws, LEAD_LOCK_FILE), `${JSON.stringify(stale)}\n`);
  return stale;
}

const lockContent = (ws: string) =>
  JSON.parse(readFileSync(join(ws, LEAD_LOCK_FILE), 'utf8')) as { pid: number; at: string };

describe('review fix: stale-lock reclaim', () => {
  it('reclaims a stale lock and cleans up the reclaim file', () => {
    const ws = workspace();
    const stale = leaveStaleLock(ws);
    const lock = acquireLeadLock(ws);
    expect(lock).toMatchObject({ ok: true, reclaimed: stale });
    expect(lockContent(ws).pid).toBe(process.pid);
    expect(existsSync(join(ws, LEAD_LOCK_RECLAIM_FILE))).toBe(false);
    if (lock.ok) lock.release();
    expect(existsSync(join(ws, LEAD_LOCK_FILE))).toBe(false);
  });

  it('lets only one of two calls that found the same stale lock take it', () => {
    const ws = workspace();
    leaveStaleLock(ws);
    let first: ReturnType<typeof acquireLeadLock> | undefined;
    // The second call judges the lock stale; before it replaces it, the
    // first call reclaims it and starts work.
    const second = acquireLeadLock(ws, () => new Date('2026-12-04T10:00:00.000Z'), {
      afterStaleCheck: () => {
        first = acquireLeadLock(ws, () => new Date('2026-12-04T09:59:59.000Z'));
      },
    });
    expect(first).toMatchObject({ ok: true });
    expect(second).toMatchObject({ ok: false, code: 'locked' });
    // The first call's lock survives the second call's attempt.
    expect(lockContent(ws).at).toBe('2026-12-04T09:59:59.000Z');
  });

  it('stays locked while another reclaim is in progress (or a crash left its file)', () => {
    const ws = workspace();
    const stale = leaveStaleLock(ws);
    writeFileSync(join(ws, LEAD_LOCK_RECLAIM_FILE), '{}\n');
    const lock = acquireLeadLock(ws);
    expect(lock).toMatchObject({ ok: false, code: 'locked' });
    expect(!lock.ok && lock.message).toContain(LEAD_LOCK_RECLAIM_FILE);
    expect(lockContent(ws)).toMatchObject({ pid: stale.pid, at: stale.at });
  });

  it('does not let a release remove a lock another call now holds', () => {
    const ws = workspace();
    const lock = acquireLeadLock(ws);
    expect(lock.ok).toBe(true);
    const other = {
      pid: process.pid + 1,
      hostname: 'another-host',
      at: '2026-12-04T11:00:00.000Z',
    };
    writeFileSync(join(ws, LEAD_LOCK_FILE), `${JSON.stringify(other)}\n`);
    if (lock.ok) lock.release();
    expect(lockContent(ws)).toMatchObject({ at: other.at });
  });
});
