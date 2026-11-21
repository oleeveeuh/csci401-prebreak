/**
 * web_fetch: fetch one public HTTP(S) page or file for a research agent.
 *
 * PB-063. Every request goes through the guarded fetch (src/tools/
 * guarded-fetch.ts): public addresses only, manual redirects re-checked hop
 * by hop, a closed content-type allowlist (PDF is accepted as bytes), and a
 * hard byte limit. The captured bytes go to the injected capture sink
 * BEFORE anything is returned, so the model only ever sees content that was
 * captured for PB-064's source capture. Refusals are returned as data with a
 * reason from a closed list, so the model can adapt; only an unexpected
 * internal error throws.
 */
import { z } from 'zod';
import type { TypedTool } from '../harness/types.js';
import { GUARD_REFUSAL_REASONS, guardedFetch, type CaptureSink } from './guarded-fetch.js';

export const WebFetchInput = z.strictObject({
  /** An absolute http(s) URL. */
  url: z.string().trim().min(1).max(2048),
});
const Refusal = z.strictObject({
  outcome: z.literal('refused'),
  reason: z.enum(GUARD_REFUSAL_REASONS),
  detail: z.string().max(512),
});
const WebFetchOutput = z.discriminatedUnion('outcome', [
  z.strictObject({
    outcome: z.literal('fetched'),
    requestedUrl: z.string().min(1),
    finalUrl: z.string().min(1),
    status: z.number().int(),
    contentType: z.string().nullable(),
    /** Captured payload size; the capture sink holds the bytes themselves. */
    byteLength: z.number().int().nonnegative(),
    fetchedAt: z.string().min(1),
    /** Decoded text for text types; null for PDFs (extraction is PB-023's). */
    text: z.string().nullable(),
  }),
  Refusal,
]);

export interface WebFetchToolOptions {
  capture: CaptureSink;
  /** Hard cap on one reply (default 2 MiB). */
  maxBytes?: number;
  /** Per-request timeout (default 15 s). */
  timeoutMs?: number;
  /** Redirects followed, each re-checked (default 4). */
  maxRedirects?: number;
  /** Tests only: allow requests to the loopback addresses. */
  allowLoopback?: boolean;
  /** Injectable transport for tests; production uses globalThis.fetch. */
  fetchImpl?: typeof globalThis.fetch;
}

/** Build the tool. Register per run; the capture sink comes from PB-064. */
export function makeWebFetchTool(options: WebFetchToolOptions): TypedTool {
  const guardOptions = {
    kind: 'web-fetch' as const,
    maxBytes: options.maxBytes ?? 2_000_000,
    timeoutMs: options.timeoutMs ?? 15_000,
    maxRedirects: options.maxRedirects ?? 4,
    allowLoopback: options.allowLoopback ?? false,
    capture: options.capture,
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
  };
  return {
    name: 'web_fetch',
    description:
      'Fetch one public http(s) page or file. Returns { outcome: "fetched", ' +
      'requestedUrl, finalUrl, status, contentType, byteLength, fetchedAt, text } ' +
      'where text is the decoded page text (null for PDF bytes), or ' +
      '{ outcome: "refused", reason, detail } for private/local addresses, ' +
      'non-http(s) schemes, disallowed content types, oversized replies, or ' +
      'redirect problems. Every fetch is captured for provenance; never cite ' +
      'a page that came back refused.',
    mutability: 'read-only',
    inputSchema: WebFetchInput,
    outputSchema: WebFetchOutput,
    async execute(raw) {
      const input = WebFetchInput.parse(raw);
      const result = await guardedFetch(guardOptions.kind, input.url, guardOptions);
      return WebFetchOutput.parse(
        result.outcome === 'fetched'
          ? {
              outcome: 'fetched',
              requestedUrl: result.requestedUrl,
              finalUrl: result.finalUrl,
              status: result.status,
              contentType: result.contentType,
              byteLength: result.byteLength,
              fetchedAt: result.fetchedAt,
              text: result.text,
            }
          : { outcome: 'refused', reason: result.reason, detail: result.detail },
      );
    },
  };
}
