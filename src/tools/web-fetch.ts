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
 *
 * PB-069: the reply carries one bounded window of the decoded text (see
 * text-window.ts), never the whole page, because every tool reply stays in
 * the conversation and the conversation is capped at 32,768 bytes. When the
 * sink saved the bytes it hands back a receipt, and the reply names the
 * saved copy (`captured.storedPath`, readable with `read` for later windows)
 * and how to cite it (`captured.cite`). The full bytes are on disk either way.
 *
 * PB-071: a captured PDF is extracted as soon as it is captured (with the
 * run's extraction limits) when the tool has a `pdfPages` reader. The reply
 * then carries one window of the first page with text and a `pdf` section:
 * the page shown, the pages that have text, and the `page:<n>` locator to
 * cite. `read` pages through the rest by page. A PDF with no text layer, or
 * one over the limits, says so in `pdf.note` and carries no text.
 */
import { z } from 'zod';
import type { TypedTool } from '../harness/types.js';
import { PdfPageReply, selectPdfPage, type CapturedPdfReader } from '../documents/captured-pdf.js';
import {
  GUARD_REFUSAL_REASONS,
  guardedFetch,
  type CaptureSink,
  type RefusalSink,
} from './guarded-fetch.js';
import {
  conversationBytesOf,
  DEFAULT_WINDOW_BYTES,
  fitWindowedReply,
  type ReplyAllowance,
  TextWindowSchema,
} from './text-window.js';
import { readableText } from '../documents/html-text.js';

export const WebFetchInput = z.strictObject({
  /** An absolute http(s) URL. */
  url: z.string().trim().min(1).max(2048),
});
const Refusal = z.strictObject({
  outcome: z.literal('refused'),
  reason: z.enum(GUARD_REFUSAL_REASONS),
  detail: z.string().max(512),
  /** The HTTP status behind an http-error refusal (PB-076). */
  status: z.number().int().min(100).max(599).optional(),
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
    /** One window of the decoded text (`<line>	<text>` per line); for a PDF,
     * of the first page with text (PB-071), or null when it has none. */
    text: z.string().nullable(),
    /** Where the window sits in the text (of the page, for a PDF); null with no text. */
    window: TextWindowSchema.nullable(),
    /** For a captured PDF (PB-071): the page shown and how to cite it. */
    pdf: PdfPageReply.optional(),
    /** The saved copy and how to cite it, when the sink returned a receipt. */
    captured: z
      .strictObject({
        storedPath: z.string().min(1),
        documentId: z.string().min(1),
        sha256: z.string().min(1),
        cite: z.record(z.string(), z.unknown()).optional(),
      })
      .nullable(),
  }),
  Refusal,
]);

export interface WebFetchToolOptions {
  capture: CaptureSink;
  /** Where a refused request is recorded before the refusal goes back to
   * the model (PB-076); unrecorded when absent (tools built ad hoc). */
  refusals?: RefusalSink;
  /** Hard cap on one reply (default 2 MiB). */
  maxBytes?: number;
  /** Per-request timeout (default 15 s). */
  timeoutMs?: number;
  /** Redirects followed, each re-checked (default 4). */
  maxRedirects?: number;
  /** Tests only: allow requests to the loopback addresses. */
  allowLoopback?: boolean;
  /** Injectable transport for tests; production uses the guard's pinned transport. */
  fetchImpl?: typeof globalThis.fetch;
  /** Text bytes in the reply's window (default 4,000). */
  windowBytes?: number;
  /** The launch's shared reply allowance (PB-069); unbounded when absent. */
  allowance?: ReplyAllowance;
  /** Reads a captured PDF's pages (PB-071); without it a PDF's text is null. */
  pdfPages?: CapturedPdfReader;
}

/** Build the tool. Register per run; the capture sink comes from PB-064. */
export function makeWebFetchTool(options: WebFetchToolOptions): TypedTool {
  const windowBytes = options.windowBytes ?? DEFAULT_WINDOW_BYTES;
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
      'requestedUrl, finalUrl, status, contentType, byteLength, fetchedAt, text, ' +
      'window, captured } where text is the FIRST window of the decoded page, each ' +
      'line written as "<line number><TAB><line>"; window gives ' +
      'totalLines, totalBytes, and next. The whole page is saved at ' +
      'captured.storedPath: call read with that path and startLine (or find) for ' +
      'later windows instead of fetching again. captured.cite says how to cite the ' +
      'page. For a PDF, text is the first page that has text and pdf says which ' +
      'page it is, which pages have text, and the locator to cite (pdf.locator, ' +
      'e.g. "page:3", appended to captured.cite.locatorPrefix); call read with ' +
      'captured.storedPath and page (or find) for other pages. pdf.note says ' +
      'plainly when a PDF has no text layer or could not be extracted. Or ' +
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
      if (result.outcome === 'refused') {
        // The refusal is recorded before the model sees it (PB-076); a
        // failing recorder fails the call, like a failing capture sink.
        options.refusals?.({
          tool: 'web-fetch',
          url: input.url,
          reason: result.reason,
          detail: result.detail,
          ...(result.status !== undefined ? { status: result.status } : {}),
        });
        const refusal = WebFetchOutput.parse({
          outcome: 'refused',
          reason: result.reason,
          detail: result.detail,
          ...(result.status !== undefined ? { status: result.status } : {}),
        });
        options.allowance?.spend(conversationBytesOf(refusal));
        return refusal;
      }
      const base = {
        outcome: 'fetched' as const,
        requestedUrl: result.requestedUrl,
        finalUrl: result.finalUrl,
        status: result.status,
        contentType: result.contentType,
        byteLength: result.byteLength,
        fetchedAt: result.fetchedAt,
        captured:
          result.captured === null
            ? null
            : {
                storedPath: result.captured.storedPath,
                documentId: result.captured.documentId,
                sha256: result.captured.sha256,
                ...(result.captured.cite !== undefined ? { cite: result.captured.cite } : {}),
              },
      };
      if (result.text === null && options.pdfPages !== undefined && result.captured !== null) {
        // PB-071: extract the captured PDF now, so this launch can read it.
        const selected = selectPdfPage(await options.pdfPages(result.captured.storedPath), {});
        if (selected.text === null) {
          const reply = WebFetchOutput.parse({
            ...base,
            text: null,
            window: null,
            pdf: selected.pdf,
          });
          options.allowance?.spend(conversationBytesOf(reply));
          return reply;
        }
        return fitWindowedReply(
          selected.text,
          {},
          {
            windowBytes,
            ...(options.allowance !== undefined ? { allowance: options.allowance } : {}),
          },
          (part) =>
            WebFetchOutput.parse({
              ...base,
              text: part.text,
              window: part.window,
              pdf: selected.pdf,
            }),
        );
      }
      if (result.text === null) {
        const reply = WebFetchOutput.parse({ ...base, text: null, window: null });
        options.allowance?.spend(conversationBytesOf(reply));
        return reply;
      }
      return fitWindowedReply(
        // An HTML page is shown as its readable text, by the rule extraction
        // segments it with, so the line numbers agree (html-text.ts).
        readableText(result.text).text,
        {},
        {
          windowBytes,
          ...(options.allowance !== undefined ? { allowance: options.allowance } : {}),
        },
        (part) => WebFetchOutput.parse({ ...base, text: part.text, window: part.window }),
      );
    },
  };
}
