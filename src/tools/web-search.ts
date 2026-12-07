/**
 * web_search: query one configurable public search endpoint for a research
 * agent (PB-063).
 *
 * Decision recorded on PB-063: the search runs as an application-owned HTTP
 * GET from this process — NOT the provider's server-side web_search tool.
 * Evaluated against the provider docs on 2026-11-21: the server-side tool
 * costs $10 per 1,000 searches plus tokens for search-generated content, its
 * fees are not token-priced (so the run budget would need new price-table
 * entries and cost accounting), the adapter rejects server_tool_use today,
 * and a server-side reply's fetched content never passes through this
 * process — so it cannot be captured for PB-064. An application-owned
 * search shares the guarded-fetch machinery, keeps one provider call shape,
 * and captures its raw results page (saved apart from citable sources; see
 * source-capture.ts). The endpoint is injectable; the default is
 * DuckDuckGo's HTML endpoint (no key required, best-effort parsing), and a
 * keyed search API can replace it without a shape change.
 *
 * Result links are returned as the target URLs web_fetch can fetch:
 * DuckDuckGo wraps each result in a redirect (`//duckduckgo.com/l/?uddg=
 * <encoded target>`), which is decoded, and a protocol-relative or relative
 * link is resolved against the results page. An ad link (`/y.js`) or a link
 * that is not http(s) is dropped. A results page with no results is the
 * honest zero, except a page that is a bot challenge (`search-blocked`) or
 * empty (`parse-failed`): those are refusals, so the agent does not read
 * "the search was blocked" as "nothing exists".
 */
import { z } from 'zod';
import type { TypedTool } from '../harness/types.js';
import {
  GUARD_REFUSAL_REASONS,
  SEARCH_REFUSAL_REASONS,
  guardedFetch,
  type CaptureSink,
  type RefusalSink,
  type SearchRefusalReason,
} from './guarded-fetch.js';

/** The default public search endpoint: DuckDuckGo's no-key HTML results. */
export const DEFAULT_SEARCH_ENDPOINT = 'https://html.duckduckgo.com/html/?q=';

export const WebSearchInput = z.strictObject({
  query: z.string().trim().min(1).max(400),
});
/** Search refusals add the search-specific reasons to the fetch guards'. */
const ALL_SEARCH_REFUSAL_REASONS = [...GUARD_REFUSAL_REASONS, ...SEARCH_REFUSAL_REASONS] as const;
const WebSearchOutput = z.discriminatedUnion('outcome', [
  z.strictObject({
    outcome: z.literal('searched'),
    query: z.string().min(1),
    results: z
      .array(
        z.strictObject({
          title: z.string().min(1).max(512),
          url: z.string().min(1).max(2048),
          snippet: z.string().max(1024),
        }),
      )
      .max(20),
    resultCount: z.number().int().nonnegative(),
    fetchedAt: z.string().min(1),
  }),
  z.strictObject({
    outcome: z.literal('refused'),
    reason: z.enum(ALL_SEARCH_REFUSAL_REASONS),
    detail: z.string().max(512),
  }),
]);

export interface WebSearchToolOptions {
  capture: CaptureSink;
  /** Where a refused search request is recorded (PB-076); unrecorded
   * when absent (tools built ad hoc). */
  refusals?: RefusalSink;
  /** Prefix of the search results URL; the query is appended, URL-encoded. */
  endpointPrefix?: string;
  maxResults?: number;
  maxBytes?: number;
  timeoutMs?: number;
  /** Redirects followed, each re-checked (default 4). */
  maxRedirects?: number;
  /** Tests only: allow requests to the loopback addresses. */
  allowLoopback?: boolean;
  /** Injectable transport for tests; production uses the guard's pinned transport. */
  fetchImpl?: typeof globalThis.fetch;
}

/** Best-effort extraction of the DuckDuckGo HTML results format. Each
 * result anchors with class "result__a" and its snippet with
 * "result__snippet"; a page in any other format parses as zero results. An
 * anchor pairs with the first snippet anchor that FOLLOWS it (and sits
 * before the next result anchor), so a result missing its snippet cannot
 * shift later snippets onto the wrong result (PB-063 review). */
function parseResults(
  html: string,
  maxResults: number,
  pageUrl: string,
): { title: string; url: string; snippet: string }[] {
  const results: { title: string; url: string; snippet: string }[] = [];
  const anchor = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  const snippets = /<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/g;
  const snippetSpans = [...html.matchAll(snippets)].map((match) => ({
    index: match.index ?? 0,
    text: stripTags(match[1] ?? ''),
  }));
  const anchorSpans = [...html.matchAll(anchor)].map((match) => ({
    index: match.index ?? 0,
    end: (match.index ?? 0) + match[0].length,
    url: resultTarget(decodeEntities((match[1] ?? '').trim()), pageUrl),
    title: stripTags(match[2] ?? ''),
  }));
  for (const [position, span] of anchorSpans.entries()) {
    if (span.title === '' || span.url === null) continue;
    const limit = anchorSpans[position + 1]?.index ?? Number.POSITIVE_INFINITY;
    const snippet = snippetSpans.find(
      (candidate) => candidate.index >= span.end && candidate.index < limit,
    );
    results.push({
      title: span.title.slice(0, 512),
      url: span.url.slice(0, 2048),
      snippet: (snippet?.text ?? '').slice(0, 1024),
    });
    if (results.length >= maxResults) break;
  }
  return results;
}

/** Hosts whose `/l/?uddg=` links are result redirects. */
const isDuckDuckGo = (host: string): boolean =>
  host === 'duckduckgo.com' || host.endsWith('.duckduckgo.com');

/**
 * The URL a result link leads to, as web_fetch can fetch it: resolved
 * against the results page (a protocol-relative `//host/…` or a relative
 * link), unwrapped from DuckDuckGo's `/l/?uddg=` redirect, and null for an
 * ad link (`/y.js`), an unparseable link, or one that is not http(s).
 */
export function resultTarget(href: string, pageUrl: string): string | null {
  if (href === '') return null;
  let url: URL;
  try {
    url = new URL(href, pageUrl);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  // The redirect is DuckDuckGo's, or the results page's own host's (a
  // relative `/l/?uddg=` link, or a self-hosted endpoint in its format).
  const redirectHost = isDuckDuckGo(host) || host === new URL(pageUrl).hostname.toLowerCase();
  const target = redirectHost && url.pathname === '/l/' ? url.searchParams.get('uddg') : null;
  if (target !== null) {
    try {
      url = new URL(target);
    } catch {
      return null;
    }
  } else if (isDuckDuckGo(host)) {
    // DuckDuckGo's own links (ads through /y.js, navigation) are not results.
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const text = url.toString();
  return text.length <= 2048 ? text : null;
}

/** Markers of a bot challenge served in place of results: DuckDuckGo's
 * anomaly page, and the common CAPTCHA and challenge widgets. */
const CHALLENGE_MARKERS =
  /anomaly-modal|challenge-form|anomaly\.js|bots use DuckDuckGo too|confirm this search was made by a human|g-recaptcha|h-captcha|cf-challenge|challenge-platform/i;

/** Why a page with no parsed results is not an honest zero, or null. */
function noResultsRefusal(page: string): { reason: SearchRefusalReason; detail: string } | null {
  if (page.trim() === '') {
    return { reason: 'parse-failed', detail: 'the search endpoint returned an empty page' };
  }
  if (CHALLENGE_MARKERS.test(page)) {
    return {
      reason: 'search-blocked',
      detail:
        'the search endpoint answered with a bot challenge instead of results; ' +
        'this says nothing about whether sources exist',
    };
  }
  return null;
}

const stripTags = (html: string) =>
  decodeEntities(
    html
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  );
// &amp; is replaced LAST, so a page's escaped entities (&amp;lt;) are not
// decoded twice (PB-063 review).
const decodeEntities = (text: string) =>
  text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');

/** Build the tool. Register per run; the capture sink comes from PB-064. */
export function makeWebSearchTool(options: WebSearchToolOptions): TypedTool {
  const endpointPrefix = options.endpointPrefix ?? DEFAULT_SEARCH_ENDPOINT;
  // The output schema caps the results array; a configured value beyond the
  // cap would turn a successful search into a validation error.
  const maxResults = Math.min(options.maxResults ?? 8, 20);
  const guardOptions = {
    kind: 'web-search' as const,
    maxBytes: options.maxBytes ?? 512_000,
    timeoutMs: options.timeoutMs ?? 15_000,
    maxRedirects: options.maxRedirects ?? 4,
    allowLoopback: options.allowLoopback ?? false,
    capture: options.capture,
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
  };
  return {
    name: 'web_search',
    description:
      'Search the public web. Returns { outcome: "searched", query, results: ' +
      '[{ title, url, snippet }], resultCount, fetchedAt } — zero results is an ' +
      'honest outcome — or { outcome: "refused", reason, detail }; reason ' +
      '"search-blocked" means the search provider served a bot challenge, not ' +
      'that nothing exists. Fetch a result with web_fetch before citing it.',
    mutability: 'read-only',
    inputSchema: WebSearchInput,
    outputSchema: WebSearchOutput,
    async execute(raw) {
      const input = WebSearchInput.parse(raw);
      const query = input.query;
      const result = await guardedFetch(
        'web-search',
        `${endpointPrefix}${encodeURIComponent(query)}`,
        guardOptions,
      );
      if (result.outcome === 'refused') {
        // Recorded before the model sees it (PB-076); a failing recorder
        // fails the call, like a failing capture sink.
        options.refusals?.({
          tool: 'web-search',
          url: `${endpointPrefix}${encodeURIComponent(query)}`,
          reason: result.reason,
          detail: result.detail,
          ...(result.status !== undefined ? { status: result.status } : {}),
        });
        return WebSearchOutput.parse({
          outcome: 'refused',
          reason: result.reason,
          detail: result.detail,
        });
      }
      const page = result.text ?? '';
      const results = parseResults(page, maxResults, result.finalUrl);
      const blocked = results.length === 0 ? noResultsRefusal(page) : null;
      if (blocked !== null) {
        // A challenge or an empty page is not "zero results": it is
        // recorded and reported as a refusal (the page is still saved).
        options.refusals?.({
          tool: 'web-search',
          url: `${endpointPrefix}${encodeURIComponent(query)}`,
          reason: blocked.reason,
          detail: blocked.detail,
        });
        return WebSearchOutput.parse({ outcome: 'refused', ...blocked });
      }
      return WebSearchOutput.parse({
        outcome: 'searched',
        query,
        results,
        resultCount: results.length,
        fetchedAt: result.fetchedAt,
      });
    },
  };
}
