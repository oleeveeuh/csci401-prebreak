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
 * and captures its raw results like any other fetch. The endpoint is
 * injectable; the default is DuckDuckGo's HTML endpoint (no key required,
 * best-effort parsing), and a keyed search API can replace it without a
 * shape change.
 */
import { z } from 'zod';
import type { TypedTool } from '../harness/types.js';
import { GUARD_REFUSAL_REASONS, guardedFetch, type CaptureSink } from './guarded-fetch.js';

/** The default public search endpoint: DuckDuckGo's no-key HTML results. */
export const DEFAULT_SEARCH_ENDPOINT = 'https://html.duckduckgo.com/html/?q=';

export const WebSearchInput = z.strictObject({
  query: z.string().trim().min(1).max(400),
});
/** Search refusals add one parse-specific reason to the fetch guards'. */
const SEARCH_REFUSAL_REASONS = [...GUARD_REFUSAL_REASONS, 'parse-failed'] as const;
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
    reason: z.enum(SEARCH_REFUSAL_REASONS),
    detail: z.string().max(512),
  }),
]);

export interface WebSearchToolOptions {
  capture: CaptureSink;
  /** Prefix of the search results URL; the query is appended, URL-encoded. */
  endpointPrefix?: string;
  maxResults?: number;
  maxBytes?: number;
  timeoutMs?: number;
  /** Redirects followed, each re-checked (default 4). */
  maxRedirects?: number;
  /** Tests only: allow requests to the loopback addresses. */
  allowLoopback?: boolean;
  /** Injectable transport for tests; production uses globalThis.fetch. */
  fetchImpl?: typeof globalThis.fetch;
}

/** Best-effort extraction of the DuckDuckGo HTML results format. Each
 * result anchors with class "result__a" and its snippet with
 * "result__snippet"; a page in any other format parses as zero results. */
function parseResults(
  html: string,
  maxResults: number,
): { title: string; url: string; snippet: string }[] {
  const results: { title: string; url: string; snippet: string }[] = [];
  const anchor = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  const snippets = /<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/g;
  const snippetList: string[] = [];
  for (const match of html.matchAll(snippets)) snippetList.push(stripTags(match[1] ?? ''));
  for (const match of html.matchAll(anchor)) {
    const url = decodeEntities((match[1] ?? '').trim());
    const title = stripTags(match[2] ?? '');
    if (title === '' || url === '') continue;
    const index = results.length;
    results.push({
      title: title.slice(0, 512),
      url: url.slice(0, 2048),
      snippet: (snippetList[index] ?? '').slice(0, 1024),
    });
    if (results.length >= maxResults) break;
  }
  return results;
}

const stripTags = (html: string) =>
  decodeEntities(
    html
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  );
const decodeEntities = (text: string) =>
  text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&nbsp;/g, ' ');

/** Build the tool. Register per run; the capture sink comes from PB-064. */
export function makeWebSearchTool(options: WebSearchToolOptions): TypedTool {
  const endpointPrefix = options.endpointPrefix ?? DEFAULT_SEARCH_ENDPOINT;
  const maxResults = options.maxResults ?? 8;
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
      'honest outcome — or { outcome: "refused", reason, detail }. Fetch a ' +
      'result with web_fetch before citing it.',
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
        return WebSearchOutput.parse({
          outcome: 'refused',
          reason: result.reason,
          detail: result.detail,
        });
      }
      const results = parseResults(result.text ?? '', maxResults);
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
