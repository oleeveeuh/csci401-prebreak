/**
 * The bounded retry of a Messages API request the provider turned away
 * with a transient status: 429 (rate limit), 529 (overloaded), or another
 * 5xx. Shared by the Claude runtime (claude-adapter.ts) and the support
 * reviewer (claude-support-reviewer.ts).
 *
 * - At most `maxRetries` (default 2) more attempts of the SAME request body
 *   after the first, so one turn makes at most three HTTP attempts.
 * - The wait before a retry is the provider's `retry-after` (seconds or an
 *   HTTP date) when it sent one, otherwise 1 s then 2 s, and never more than
 *   `maxWaitMs` (default 20 s).
 * - A retry is made only when the wait plus `minAttemptMs` (default 2 s)
 *   still fits before the request's deadline (the per-request timeout,
 *   itself clamped to the launch's and the run's remaining time); otherwise
 *   the last status is the failure.
 * - Nothing else is retried: not 4xx other than 429 (a bad request or key
 *   stays bad), not a timeout or network failure (the request may have
 *   reached the provider and been billed), and not a reply that arrived
 *   but was unusable.
 *
 * Accounting: the provider does not bill a request it refused with one of
 * these statuses, and such a reply carries no usage. The attempts of one
 * request therefore share ONE reservation and count as ONE request against
 * the caps; the request is charged once, at its measured usage if the last
 * attempt reported one, or its reservation if it did not (as before).
 */

export interface RetryPolicy {
  /** Retries after the first attempt (0 disables retrying). */
  maxRetries: number;
  /** The longest single wait, whatever `retry-after` asked for. */
  maxWaitMs: number;
  /** Time a retried attempt needs at least, beside its wait. */
  minAttemptMs: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxRetries: 2,
  maxWaitMs: 20_000,
  minAttemptMs: 2_000,
};

/** Backoff when the provider sent no usable `retry-after`. */
const BASE_BACKOFF_MS = 1_000;

/** Whether an HTTP status is one a retry can get past. */
export function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 529 || (status >= 500 && status <= 599);
}

/**
 * How long to wait before retry number `retry` (0-based): the provider's
 * `retry-after` when it parses, otherwise exponential backoff; capped at
 * `maxWaitMs`, never negative.
 */
export function retryDelayMs(
  retryAfter: string | null | undefined,
  retry: number,
  policy: RetryPolicy = DEFAULT_RETRY_POLICY,
  now: number = Date.now(),
): number {
  let wait = BASE_BACKOFF_MS * 2 ** retry;
  const value = retryAfter?.trim() ?? '';
  if (/^\d+(\.\d+)?$/.test(value)) {
    wait = Math.ceil(Number(value) * 1000);
  } else if (value !== '') {
    const at = Date.parse(value);
    if (Number.isFinite(at)) wait = at - now;
  }
  return Math.max(0, Math.min(policy.maxWaitMs, wait));
}

/**
 * The wait before the next attempt, or null when no retry is allowed: the
 * status is not retryable, the retries are spent, or the wait and one more
 * attempt would not fit before `deadlineAt`.
 */
export function nextRetryWait(input: {
  status: number;
  retryAfter: string | null | undefined;
  /** Retries already made for this request. */
  retries: number;
  deadlineAt: number;
  policy?: RetryPolicy;
  now?: number;
}): number | null {
  const policy = input.policy ?? DEFAULT_RETRY_POLICY;
  const now = input.now ?? Date.now();
  if (!isRetryableStatus(input.status) || input.retries >= policy.maxRetries) return null;
  const wait = retryDelayMs(input.retryAfter, input.retries, policy, now);
  return now + wait + policy.minAttemptMs <= input.deadlineAt ? wait : null;
}

/** Wait `ms`, or reject as soon as `signal` aborts (a timeout or close()). */
export function sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Block the thread for `ms` (the support reviewer is synchronous). */
export function sleepSync(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** The words a failure message uses for what was retried. */
export function retriedNote(retries: number): string {
  return retries === 0
    ? 'no retry; reservation retained'
    : `retried ${retries} time${retries === 1 ? '' : 's'}; reservation retained`;
}
