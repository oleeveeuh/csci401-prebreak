/**
 * read: read one text file from the task's own workspace (PB-063).
 *
 * The workspace-limited read the researcher roles' policies already name.
 * The path must be workspace-relative and resolve INSIDE the workspace root
 * (absolute paths, `..` segments, and symlinks that escape are refused);
 * only regular files within the byte limit, decoded as UTF-8. Binary
 * content is refused, not mangled. Read results are already on disk, so
 * nothing here goes through the capture sink — capture is for what the
 * network tools fetch (PB-064's seam).
 *
 * PB-069: a reply carries one bounded window of the file (see
 * text-window.ts) — numbered lines, the file's total size, and where the
 * next window starts — never the whole file, because every tool reply stays
 * in the conversation and the conversation is capped at 32,768 bytes. The
 * agent pages with `startLine`/`startChar` or jumps with `find`.
 *
 * PB-071: a PDF the task captured is read by page. `page` picks the page
 * (default: the first with text), `find` without `page` jumps to the first
 * page containing the phrase, and `startLine`/`find` then window within that
 * page. The reply's `pdf` section names the page and its `page:<n>`
 * locator. A PDF with no text layer, or one over the extraction limits, is
 * refused with the reason; any other binary file is still refused.
 */
import { realpath } from 'node:fs/promises';
import { readFile, stat } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { z } from 'zod';
import type { TypedTool } from '../harness/types.js';
import { decodeTextBytes } from '../documents/text-decoding.js';
import { readableText } from '../documents/html-text.js';
import { PdfPageReply, selectPdfPage, type CapturedPdfReader } from '../documents/captured-pdf.js';
import {
  DEFAULT_WINDOW_BYTES,
  fitWindowedReply,
  type ReplyAllowance,
  TextWindowSchema,
  WindowRequest,
} from './text-window.js';

export const ReadInput = z.strictObject({
  /** Workspace-relative path of a text file (documents, snapshots, notes). */
  path: z.string().trim().min(1).max(512),
  ...WindowRequest.shape,
  /** For a captured PDF (PB-071): the page to read (default: first with text). */
  page: z.number().int().positive().optional(),
});
const ReadOutput = z.discriminatedUnion('outcome', [
  z.strictObject({
    outcome: z.literal('read'),
    /** The path as requested (never user content: the workspace's own). */
    path: z.string().min(1),
    byteLength: z.number().int().nonnegative(),
    /** One window of the file: `<line>	<text>` per line (PB-069). */
    text: z.string().min(0),
    window: TextWindowSchema,
    /** For a captured PDF (PB-071): the page shown and how to cite it. */
    pdf: PdfPageReply.optional(),
  }),
  z.strictObject({
    outcome: z.literal('refused'),
    reason: z.enum([
      'outside-workspace',
      'not-found',
      'not-a-file',
      'too-large',
      'binary-content',
      'empty-path',
      'no-text-layer',
      'pdf-not-extracted',
      'page-not-applicable',
      'no-such-page',
    ]),
    detail: z.string().max(512),
  }),
]);

export interface ReadWorkspaceToolOptions {
  /** Hard cap on one file (default 8 MB; only one window is ever returned). */
  maxBytes?: number;
  /** Text bytes in one window (default 4,000). */
  windowBytes?: number;
  /** The launch's shared reply allowance (PB-069); unbounded when absent. */
  allowance?: ReplyAllowance;
  /** Reads a captured PDF's pages (PB-071); without it a PDF is binary. */
  pdfPages?: CapturedPdfReader;
}

const looksBinary = (bytes: Uint8Array): boolean => {
  // A NUL byte anywhere is the classic binary tell; UTF-8 text has none.
  // The whole buffer is scanned (files are already size-capped), so a text
  // head over a binary tail cannot be handed to the model (PB-063 review).
  return bytes.includes(0);
};

/** Build the tool bound to one workspace root. Register per run. */
export function makeReadWorkspaceTool(
  workspaceRoot: string,
  options: ReadWorkspaceToolOptions = {},
): TypedTool {
  const maxBytes = options.maxBytes ?? 8_000_000;
  const windowBytes = options.windowBytes ?? DEFAULT_WINDOW_BYTES;
  // The root is compared in its REAL form: temp roots (and mounts) are often
  // reached through a symlink, and a realpath check against a symlinked root
  // would refuse every file (PB-063).
  let realRoot: string | null = null;
  const resolveRoot = async (): Promise<string> =>
    (realRoot ??= await realpath(resolve(workspaceRoot)));
  /** One window of one page of a captured PDF, or a refusal saying why. */
  const readCapturedPdf = (
    requested: string,
    byteLength: number,
    pages: Awaited<ReturnType<CapturedPdfReader>>,
    input: z.infer<typeof ReadInput>,
  ) => {
    const selected = selectPdfPage(pages, { page: input.page, find: input.find });
    if (selected.pdf.status !== 'text' || selected.pdf.page === null) {
      return ReadOutput.parse({
        outcome: 'refused',
        reason:
          selected.pdf.status === 'no-text'
            ? 'no-text-layer'
            : selected.pdf.status === 'refused'
              ? 'pdf-not-extracted'
              : 'no-such-page',
        detail: (selected.pdf.note ?? requested).slice(0, 512),
      });
    }
    const windowRequest = {
      ...(input.startLine !== undefined ? { startLine: input.startLine } : {}),
      ...(input.startChar !== undefined ? { startChar: input.startChar } : {}),
      ...(selected.findInPage && input.find !== undefined ? { find: input.find } : {}),
    };
    return fitWindowedReply(
      selected.text ?? '',
      windowRequest,
      {
        windowBytes,
        ...(options.allowance !== undefined ? { allowance: options.allowance } : {}),
      },
      (part) =>
        ReadOutput.parse({
          outcome: 'read',
          path: requested,
          byteLength,
          text: part.text,
          window: part.window,
          pdf: selected.pdf,
        }),
    );
  };
  return {
    name: 'read',
    description:
      "Read one text file from this task's workspace (documents, extracted " +
      'text, snapshots, notes). path is workspace-relative; absolute paths, ' +
      '`..` segments, and paths that escape the workspace are refused, as are ' +
      'binary files and files over the size limit. Returns { outcome: "read", ' +
      'path, byteLength, text, window } or { outcome: "refused", reason, detail }. ' +
      'text is ONE window of the file, each line written as "<line number><TAB><line>"; ' +
      'window gives totalLines, totalBytes, and next (the startLine/startChar to ' +
      'pass for the next window, null at the end). Pass find to jump to the first ' +
      'line containing a phrase, case-insensitive and within one line ' +
      '(window.matchLines lists lines that contain it); the window shows the ' +
      'match, starting inside a long line at window.startChar if needed, or ' +
      'window.note says why it cannot. ' +
      'Quote a line without its number and tab. A PDF captured by web_fetch ' +
      '(research/captured/<sha256>.pdf) is read by page: pass page (default: the ' +
      'first page with text), or find to jump to the first page containing a ' +
      "phrase; the reply's pdf section names the page, the pages with text, " +
      'nextPage, and the locator to cite (e.g. "page:3"). A PDF with no text ' +
      'layer is refused as no-text-layer.',
    mutability: 'read-only',
    inputSchema: ReadInput,
    outputSchema: ReadOutput,
    async execute(raw) {
      const input = ReadInput.parse(raw);
      const requested = input.path;
      if (requested.trim() === '' || resolve(requested) === requested) {
        // An absolute path (or an empty one) is refused before any lookup.
        return ReadOutput.parse({
          outcome: 'refused',
          reason: 'outside-workspace',
          detail: 'the path must be workspace-relative',
        });
      }
      if (requested.split(/[\\/]/).includes('..')) {
        return ReadOutput.parse({
          outcome: 'refused',
          reason: 'outside-workspace',
          detail: '`..` segments are not allowed',
        });
      }
      const root = await resolveRoot();
      const target = resolve(root, requested);
      if (target !== root && !target.startsWith(root + sep)) {
        return ReadOutput.parse({
          outcome: 'refused',
          reason: 'outside-workspace',
          detail: 'the path resolves outside the workspace',
        });
      }
      let real: string | undefined;
      try {
        real = await realpath(target);
      } catch {
        return ReadOutput.parse({ outcome: 'refused', reason: 'not-found', detail: requested });
      }
      // A symlink inside the workspace may still point outside it.
      if (real !== root && !real.startsWith(root + sep)) {
        return ReadOutput.parse({
          outcome: 'refused',
          reason: 'outside-workspace',
          detail: 'the path resolves outside the workspace',
        });
      }
      const info = await stat(real).catch(() => undefined);
      if (info === undefined) {
        return ReadOutput.parse({ outcome: 'refused', reason: 'not-found', detail: requested });
      }
      if (!info.isFile()) {
        return ReadOutput.parse({
          outcome: 'refused',
          reason: 'not-a-file',
          detail: requested,
        });
      }
      // A captured PDF is bounded by the extraction limits, not the text
      // file cap: only one window of one page is ever returned (PB-071).
      if (options.pdfPages !== undefined) {
        const pages = await options.pdfPages(requested);
        if (pages.status !== 'not-a-captured-pdf') {
          return readCapturedPdf(requested, info.size, pages, input);
        }
      }
      if (info.size > maxBytes) {
        return ReadOutput.parse({
          outcome: 'refused',
          reason: 'too-large',
          detail: `${info.size} bytes exceeds the ${maxBytes}-byte limit`,
        });
      }
      if (input.page !== undefined) {
        return ReadOutput.parse({
          outcome: 'refused',
          reason: 'page-not-applicable',
          detail: 'page applies only to a PDF captured in this task; use startLine or find',
        });
      }
      const bytes = await readFile(real);
      if (looksBinary(bytes)) {
        return ReadOutput.parse({
          outcome: 'refused',
          reason: 'binary-content',
          detail: requested,
        });
      }
      const { path: _path, page: _page, ...windowRequest } = input;
      void _path;
      void _page;
      return fitWindowedReply(
        // The rule extraction uses too (decoding, then an HTML page's
        // readable text), so a quoted passage and its line number match.
        readableText(decodeTextBytes(bytes)?.text ?? new TextDecoder('utf-8').decode(bytes)).text,
        windowRequest,
        {
          windowBytes,
          ...(options.allowance !== undefined ? { allowance: options.allowance } : {}),
        },
        (part) =>
          ReadOutput.parse({
            outcome: 'read',
            path: requested,
            byteLength: bytes.byteLength,
            text: part.text,
            window: part.window,
          }),
      );
    },
  };
}
