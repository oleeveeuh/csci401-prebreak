/**
 * PB-076: the run-time record of every fetch a public source refused.
 *
 * A refusal used to live only in the tool reply the model saw, so after a
 * run nobody could tell "the agent found the right page and the site
 * refused it" from "the agent found nothing". Every refused fetch is now
 * written through to `research/refused-fetches.json` with the URL, the
 * guard's reason, the HTTP status when there was one, and the launch and
 * field it belonged to. The file is appended run-time state, like the
 * captured-source manifest (PB-064): never a baseline, never rewritten
 * about past entries.
 *
 * A refusal is a fact about the source, never an instruction to work
 * around: no pretending to be a browser, no ignoring a site's access
 * rules. What a run does with a waiting field is PB-076's follow-up pass.
 *
 * Application-owned schema. It never imports from the harness.
 */
import { z } from 'zod';
import { Id } from './project-input.js';
import { GUARD_REFUSAL_REASONS, SEARCH_REFUSAL_REASONS } from '../tools/guarded-fetch.js';
import { RequestId } from './research-request.js';

/** Why a fetch was refused: the guard's closed list (PB-063), plus
 * web_search's own refusals (an unreadable or empty page, a bot challenge). */
export const RefusedFetchReason = z.enum([...GUARD_REFUSAL_REASONS, ...SEARCH_REFUSAL_REASONS]);
export type RefusedFetchReason = z.infer<typeof RefusedFetchReason>;

/** One refused fetch, as the run records it. */
export const RefusedFetchRecord = z.strictObject({
  /** The requested tool: the URL the tool asked for (web_search: the
   * search endpoint). */
  tool: z.enum(['web-fetch', 'web-search']),
  url: z.string().min(1).max(2048),
  reason: RefusedFetchReason,
  /** The HTTP status, when the refusal came from one (http-error). */
  status: z.number().int().min(100).max(599).optional(),
  /** The guard's bounded detail (≤ 512 characters). */
  detail: z.string().min(1).max(512),
  /** When the refusal happened: a full ISO-8601 timestamp. */
  at: z.string().datetime(),
  /** The launch the fetch belonged to, when one was in flight. The
   * execution id is `lead:<fieldId>:attempt-<n>` (the Lead step's). */
  fieldId: Id.optional(),
  attempt: z.number().int().positive().optional(),
  role: z.string().trim().min(1).max(64).optional(),
  executionId: z.string().trim().min(1).max(256).optional(),
});
export type RefusedFetchRecord = z.infer<typeof RefusedFetchRecord>;

/** `refused-fetch-record-1`: the appended run-time record of refusals. */
export const RefusedFetchRecord1 = z.strictObject({
  formatVersion: z.literal('refused-fetch-record-1'),
  taskId: RequestId,
  /** When this record was last written. */
  updatedAt: z.string().datetime(),
  /** Every refused fetch, in refusal order. The same URL may appear more
   * than once — a retry's refusal is its own fact, and two refusals can
   * share a timestamp (an injectable clock, or one that simply has
   * millisecond resolution) — so entries are not deduplicated. */
  entries: z.array(RefusedFetchRecord).max(1_000),
});
export type RefusedFetchRecord1 = z.infer<typeof RefusedFetchRecord1>;

/** Workspace path of the refused-fetch record. */
export const REFUSED_FETCHES_PATH = 'research/refused-fetches.json';

/**
 * The refusal reasons that mean "the source was found but refused the
 * download": an http 4xx access refusal (401, 403, 429; a 404 is the
 * honest not-found, and a 5xx is the site failing, not refusing), a
 * content type the guard does not accept, and a reply too large for the
 * guard. A person saving the page in a browser supplies what these
 * refuse. Availability failures (dns, timeout, network) and rule
 * violations (private address, scheme, redirects) are recorded but do not
 * mark a field waiting: the URL itself is the problem, not the site's
 * access rules.
 *
 * A refused SEARCH never waits on a document: the search endpoint refusing
 * (a 403 or 429 from the search provider, a challenge page) says nothing
 * about any source, and there is no document a person could save for it.
 */
export function refusalWaitsOnDocument(
  reason: RefusedFetchReason,
  status: number | undefined,
  tool: RefusedFetchRecord['tool'],
): boolean {
  if (tool === 'web-search') return false;
  if (reason === 'disallowed-content-type' || reason === 'too-large') return true;
  return (
    reason === 'http-error' &&
    status !== undefined &&
    status >= 400 &&
    status < 600 &&
    status !== 404
  );
}

/** One field still waiting on a hand-supplied document, with the URLs
 * whose refusal put it there. */
export interface WaitingOnDocument {
  fieldId: string;
  /** The refused URLs that wait on a document, in refusal order. */
  urls: string[];
}

/**
 * Which fields a record of refusals leaves waiting on a document: fields
 * whose refused URLs wait (see refusalWaitsOnDocument), most recent first.
 * The caller decides which of these are still unfinished (coverage).
 */
export function waitingOnDocumentFields(
  entries: readonly RefusedFetchRecord[],
): WaitingOnDocument[] {
  const byField = new Map<string, string[]>();
  for (const entry of entries) {
    if (entry.fieldId === undefined) continue;
    if (!refusalWaitsOnDocument(entry.reason, entry.status, entry.tool)) continue;
    const urls = byField.get(entry.fieldId) ?? [];
    if (!urls.includes(entry.url)) urls.push(entry.url);
    byField.set(entry.fieldId, urls);
  }
  return [...byField.entries()].map(([fieldId, urls]) => ({ fieldId, urls }));
}
