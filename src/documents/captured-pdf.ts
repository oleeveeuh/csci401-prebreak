/**
 * PB-071: a captured PDF's text, readable by the agent that fetched it.
 *
 * `web_fetch` saves a PDF's bytes (PB-064) but could hand back no text, and
 * `read` refuses binary files, so before this card an agent could not read a
 * PDF it had just fetched; the text only appeared when the round's
 * extraction ran, after the launch was over. `capturedPdfReader` extracts a
 * captured PDF on first use, with the same extractor and the same default
 * limits as the run's own extraction (src/documents/extraction.ts), and
 * keeps the page texts beside the capture at
 * `research/captured-text/<sha256>.json`. Pages are numbered as extraction
 * numbers them, so `page:<n>` is the locator claim verification resolves.
 *
 * Three answers, each stated plainly:
 * - `text`: the pages, with each page's outcome;
 * - `no-text`: the PDF has no text layer (image-only or blank). No OCR engine
 *   ships with the repository, so there is nothing to read;
 * - `refused`: the PDF could not be extracted within the limits (too many
 *   pages, too many characters, too slow), or is encrypted or corrupt; the
 *   reason says which.
 */
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { Buffer } from 'node:buffer';
import { z } from 'zod';
import {
  CAPTURED_MANIFEST_PATH,
  CapturedDocumentManifest,
  capturedManifestEntry,
  contentTypeToFormat,
} from '../schemas/source-capture.js';
import { textHasFindMatch } from '../tools/text-window.js';
import { extractDocument, type ExtractionOptions } from './extraction.js';

/** Where the page texts of captured PDFs are kept, by the PDF's sha256. */
export const CAPTURED_TEXT_DIR = 'research/captured-text';

const PageText = z.strictObject({
  page: z.number().int().positive(),
  outcome: z.enum(['success', 'empty', 'ocr-needed']),
  text: z.string(),
});

const CapturedPdfText = z.strictObject({
  formatVersion: z.literal('captured-pdf-text-1'),
  documentId: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  storedPath: z.string().min(1),
  /** The extraction's status and reason, as extraction reported them. */
  extractionStatus: z.string().min(1),
  extractionReason: z.string().nullable(),
  pages: z.array(PageText),
});
type CapturedPdfText = z.infer<typeof CapturedPdfText>;

export type CapturedPdfPages =
  | { status: 'text'; documentId: string; pages: { page: number; outcome: string; text: string }[] }
  | { status: 'no-text'; documentId: string; reason: string; pageCount: number }
  | { status: 'refused'; reason: string }
  | { status: 'not-a-captured-pdf' };

/** Reads one captured PDF's pages by its workspace-relative stored path. */
export type CapturedPdfReader = (storedPath: string) => Promise<CapturedPdfPages>;

const NO_TEXT_REASON =
  'this PDF has no text layer (its pages are images or blank) and no OCR engine is available, ' +
  'so no text can be read from it';

function writeOnce(path: string, data: string): void {
  if (existsSync(path)) return;
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temp, 'wx');
  try {
    writeSync(fd, Buffer.from(data, 'utf8'));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
}

function answer(saved: CapturedPdfText): CapturedPdfPages {
  if (saved.extractionStatus === 'success') {
    return { status: 'text', documentId: saved.documentId, pages: saved.pages };
  }
  if (saved.extractionStatus === 'ocr-needed' || saved.extractionStatus === 'empty') {
    // A PDF with some text pages and some image pages extracts as
    // ocr-needed; the pages that have text are still readable.
    if (saved.pages.some((page) => page.outcome === 'success')) {
      return { status: 'text', documentId: saved.documentId, pages: saved.pages };
    }
    return {
      status: 'no-text',
      documentId: saved.documentId,
      reason: NO_TEXT_REASON,
      pageCount: saved.pages.length,
    };
  }
  return {
    status: 'refused',
    reason: `the PDF could not be extracted (${saved.extractionStatus}): ${saved.extractionReason ?? 'no reason given'}`,
  };
}

/**
 * Build the reader for one workspace. `limits` defaults to the run's own
 * extraction limits, so the agent reads exactly what verification will.
 */
export function capturedPdfReader(
  workspaceRoot: string,
  limits: ExtractionOptions = {},
): CapturedPdfReader {
  const root = resolve(workspaceRoot);
  return async (storedPath) => {
    const manifestPath = join(root, CAPTURED_MANIFEST_PATH);
    if (!existsSync(manifestPath)) return { status: 'not-a-captured-pdf' };
    const manifest = CapturedDocumentManifest.parse(JSON.parse(readFileSync(manifestPath, 'utf8')));
    const record = manifest.entries.find((entry) => entry.storedPath === storedPath);
    if (record === undefined || contentTypeToFormat(record.contentType) !== 'pdf') {
      return { status: 'not-a-captured-pdf' };
    }
    const textPath = join(root, CAPTURED_TEXT_DIR, `${record.sha256}.json`);
    if (existsSync(textPath)) {
      const saved = CapturedPdfText.safeParse(JSON.parse(readFileSync(textPath, 'utf8')));
      if (saved.success && saved.data.sha256 === record.sha256) return answer(saved.data);
    }
    const extracted = await extractDocument(
      { ...capturedManifestEntry(record), originalPath: record.storedPath },
      root,
      limits,
    );
    const byPage = new Map(
      extracted.segments
        .filter((segment) => segment.page !== undefined)
        .map((segment) => [segment.page!, segment.text]),
    );
    const saved = CapturedPdfText.parse({
      formatVersion: 'captured-pdf-text-1',
      documentId: record.documentId,
      sha256: record.sha256,
      storedPath: record.storedPath,
      extractionStatus: extracted.status,
      extractionReason: extracted.reason,
      pages: extracted.pages.map(({ page, outcome }) => ({
        page,
        outcome,
        text: byPage.get(page) ?? '',
      })),
    });
    // Only a deterministic outcome is kept; a time limit may pass next time.
    if (!(extracted.status === 'limit-exceeded' && /time limit/.test(extracted.reason ?? ''))) {
      writeOnce(textPath, `${JSON.stringify(saved, null, 2)}\n`);
    }
    return answer(saved);
  };
}

/** What a tool reply says about the PDF page it shows (PB-071). */
export const PdfPageReply = z.strictObject({
  status: z.enum(['text', 'no-text', 'refused']),
  /** The page shown; null when nothing is shown. */
  page: z.number().int().positive().nullable(),
  totalPages: z.number().int().nonnegative().nullable(),
  /** Pages that have extractable text. */
  pagesWithText: z.array(z.number().int().positive()).nullable(),
  /** Append to captured.cite's locatorPrefix to cite this page, e.g. "page:3". */
  locator: z.string().nullable(),
  /** The next page with text after this one; null at the last. */
  nextPage: z.number().int().positive().nullable(),
  /** For `find`: pages whose text contains the phrase (at most 20). */
  matchPages: z.array(z.number().int().positive()).max(20).optional(),
  note: z.string().max(512).optional(),
});
export type PdfPageReply = z.infer<typeof PdfPageReply>;

/**
 * Pick the page a request asks for: `page` when given; otherwise the first
 * page whose text contains `find`; otherwise the first page with text.
 * Returns the page's text (for the usual windowing) and the reply's `pdf`
 * description, or a reply with no text and a note saying why.
 */
export function selectPdfPage(
  pages: CapturedPdfPages,
  request: { page?: number | undefined; find?: string | undefined },
): { text: string | null; pdf: PdfPageReply; findInPage: boolean } {
  if (pages.status === 'no-text') {
    return {
      text: null,
      findInPage: false,
      pdf: {
        status: 'no-text',
        page: null,
        totalPages: pages.pageCount,
        pagesWithText: [],
        locator: null,
        nextPage: null,
        note: pages.reason,
      },
    };
  }
  if (pages.status === 'refused' || pages.status === 'not-a-captured-pdf') {
    return {
      text: null,
      findInPage: false,
      pdf: {
        status: 'refused',
        page: null,
        totalPages: null,
        pagesWithText: null,
        locator: null,
        nextPage: null,
        note:
          pages.status === 'refused'
            ? pages.reason.slice(0, 512)
            : 'this path is not a PDF captured in this task',
      },
    };
  }
  const withText = pages.pages.filter((page) => page.outcome === 'success').map((p) => p.page);
  const base = {
    status: 'text' as const,
    totalPages: pages.pages.length,
    pagesWithText: withText,
  };
  let pageNumber: number | undefined = request.page;
  let matchPages: number[] | undefined;
  let findInPage = false;
  if (pageNumber === undefined && request.find !== undefined) {
    // A page matches as the page's window matches, line by line (code review
    // fix): a phrase found only across a page's line break chose a page whose
    // window then reported no match.
    const find = request.find;
    matchPages = pages.pages
      .filter((page) => textHasFindMatch(page.text, find))
      .map((page) => page.page)
      .slice(0, 20);
    if (matchPages.length === 0) {
      return {
        text: null,
        findInPage: false,
        pdf: {
          ...base,
          page: null,
          locator: null,
          nextPage: null,
          matchPages,
          note: `"${request.find.slice(0, 100)}" does not occur on any page`,
        },
      };
    }
    pageNumber = matchPages[0];
    findInPage = true;
  } else if (request.find !== undefined) {
    findInPage = true;
  }
  pageNumber ??= withText[0] ?? 1;
  const page = pages.pages.find((candidate) => candidate.page === pageNumber);
  if (page === undefined) {
    return {
      text: null,
      findInPage: false,
      pdf: {
        ...base,
        page: null,
        locator: null,
        nextPage: null,
        note: `the PDF has ${pages.pages.length} pages; there is no page ${pageNumber}`,
      },
    };
  }
  const nextPage = withText.find((candidate) => candidate > page.page) ?? null;
  return {
    text: page.outcome === 'success' ? page.text : null,
    findInPage,
    pdf: {
      ...base,
      page: page.page,
      locator: `page:${page.page}`,
      nextPage,
      ...(matchPages !== undefined ? { matchPages } : {}),
      ...(page.outcome === 'success'
        ? {}
        : {
            note:
              page.outcome === 'ocr-needed'
                ? `page ${page.page} is an image with no text layer; no OCR engine is available`
                : `page ${page.page} has no text`,
          }),
    },
  };
}
