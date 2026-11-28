/**
 * PB-069: bounded parts of a long text for the research tools' replies.
 *
 * A Claude tool launch holds EVERY turn of its conversation — system prompt,
 * tool definitions, and every tool reply so far — under `maxInputBytes`
 * (at most 32,768 bytes), and a conversation over the cap is refused, not
 * clipped. A whole fetched page or a whole workspace file does not fit, so
 * `read` and `web_fetch` hand back one window of the text at a time: the
 * lines in the window, each prefixed with its line number, the total size,
 * and where the next window starts. The agent asks for the next window (or
 * for the window around a search term) with another call; the full bytes
 * stay on disk, captured and extracted.
 *
 * Line numbers are the extraction's own: lines split on CR LF, LF, or CR,
 * numbered from 1, blank lines included (src/documents/extraction.ts), so a
 * line shown here is the `line:<n>` locator verification resolves.
 *
 * The per-launch reply allowance (`ReplyAllowance`) keeps the SUM of the
 * replies inside the conversation cap: each reply is sized to what the
 * launch has left, and once it is spent a reply says so instead of
 * overflowing the conversation.
 */
import { Buffer } from 'node:buffer';
import { z } from 'zod';

/** Default text bytes in one window, before the reply's JSON encoding. */
export const DEFAULT_WINDOW_BYTES = 4_000;

/** Below this many bytes of room, a reply carries no text, only the note. */
const MIN_USEFUL_WINDOW_BYTES = 200;

/** Room kept for the final "no room left" reply (its encoded size, with margin). */
const NOTE_RESERVE_BYTES = 600;

/** How many matching line numbers a `find` reports. */
const MAX_MATCH_LINES = 20;

/** Lines shown before a `find` match, so the match has its context. */
const CONTEXT_LINES_BEFORE_MATCH = 2;

/** Characters shown before a match that sits inside one long line. */
const CONTEXT_CHARS_BEFORE_MATCH = 200;

/** Where a window may start: a line, and optionally a character within it. */
export const WindowRequest = z.strictObject({
  /** First line to show (1-based); default 1. */
  startLine: z.number().int().positive().optional(),
  /** Character offset inside `startLine` for a line longer than one window. */
  startChar: z.number().int().nonnegative().optional(),
  /** Show the window around the first line at or after startLine containing
   * this text (case-insensitive), and list the lines that contain it. */
  find: z.string().trim().min(1).max(200).optional(),
});
export type WindowRequest = z.infer<typeof WindowRequest>;

/** The model-facing description of one window. */
export const TextWindowSchema = z.strictObject({
  startLine: z.number().int().nonnegative(),
  endLine: z.number().int().nonnegative(),
  totalLines: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  /** Set when the window starts inside a long line. */
  startChar: z.number().int().nonnegative().optional(),
  /** Where the next window starts; null when this window reaches the end. */
  next: z
    .strictObject({
      startLine: z.number().int().positive(),
      startChar: z.number().int().nonnegative(),
    })
    .nullable(),
  /** For `find`: lines containing the text (at most 20), or [] when none. */
  matchLines: z.array(z.number().int().positive()).max(MAX_MATCH_LINES).optional(),
  /** Why the window is short or empty, when it is. */
  note: z.string().max(512).optional(),
});
export type TextWindow = z.infer<typeof TextWindowSchema>;

/** Split exactly as extraction does, so line numbers agree. */
export const splitLines = (text: string): string[] => text.split(/\r\n|\n|\r/);

/** UTF-8 byte length. */
const bytesOf = (text: string): number => Buffer.byteLength(text, 'utf8');

/**
 * The largest prefix of `text` (from character `from`) whose UTF-8 size is
 * at most `maxBytes`, never splitting a surrogate pair.
 */
function sliceToBytes(text: string, from: number, maxBytes: number): string {
  let used = 0;
  let end = from;
  while (end < text.length) {
    const code = text.codePointAt(end)!;
    const width = code > 0xffff ? 2 : 1;
    const size = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    if (used + size > maxBytes) break;
    used += size;
    end += width;
  }
  return text.slice(from, end);
}

/**
 * One window of `text`: numbered lines (`<n>\t<line>`) within `maxBytes` of
 * shown text, starting at the request's line (or around its `find` match).
 */
export function windowText(
  text: string,
  request: WindowRequest,
  maxBytes: number,
): { text: string; window: TextWindow } {
  const lines = splitLines(text);
  const totalLines = text === '' ? 0 : lines.length;
  const totalBytes = bytesOf(text);
  let startLine = Math.max(1, request.startLine ?? 1);
  let startChar = request.startChar ?? 0;
  let matchLines: number[] | undefined;
  let note: string | undefined;

  if (request.find !== undefined) {
    const needle = request.find.toLowerCase();
    matchLines = [];
    for (let index = startLine - 1; index < lines.length; index += 1) {
      if (lines[index]!.toLowerCase().includes(needle)) {
        matchLines.push(index + 1);
        if (matchLines.length >= MAX_MATCH_LINES) break;
      }
    }
    if (matchLines.length === 0) {
      return {
        text: '',
        window: {
          startLine: 0,
          endLine: 0,
          totalLines,
          totalBytes,
          next: null,
          matchLines,
          note: `"${request.find.slice(0, 100)}" does not occur at or after line ${startLine}`,
        },
      };
    }
    const first = matchLines[0]!;
    const matchLine = lines[first - 1]!;
    if (bytesOf(matchLine) > maxBytes) {
      // The match sits inside a long line: start just before it.
      startLine = first;
      startChar = Math.max(0, matchLine.toLowerCase().indexOf(needle) - CONTEXT_CHARS_BEFORE_MATCH);
    } else {
      startLine = Math.max(1, first - CONTEXT_LINES_BEFORE_MATCH);
      startChar = 0;
    }
  }

  if (totalLines === 0 || startLine > totalLines) {
    return {
      text: '',
      window: {
        startLine: 0,
        endLine: 0,
        totalLines,
        totalBytes,
        next: null,
        ...(matchLines !== undefined ? { matchLines } : {}),
        note: totalLines === 0 ? 'the text is empty' : `the text has ${totalLines} lines`,
      },
    };
  }
  if (maxBytes < MIN_USEFUL_WINDOW_BYTES) {
    return {
      text: '',
      window: {
        startLine: 0,
        endLine: 0,
        totalLines,
        totalBytes,
        next: { startLine, startChar },
        ...(matchLines !== undefined ? { matchLines } : {}),
        note:
          'this launch has no room left in its conversation for more text; ' +
          'reply now with your Research Packet from what you have already read',
      },
    };
  }

  const shown: string[] = [];
  let used = 0;
  let line = startLine;
  let next: TextWindow['next'] = null;
  for (; line <= totalLines; line += 1) {
    const full = lines[line - 1]!;
    const from = line === startLine ? Math.min(startChar, full.length) : 0;
    const prefix = `${line}\t`;
    const room = maxBytes - used - bytesOf(prefix) - 1;
    const rest = full.slice(from);
    if (bytesOf(rest) <= room) {
      shown.push(`${prefix}${rest}`);
      used += bytesOf(prefix) + bytesOf(rest) + 1;
      continue;
    }
    if (shown.length === 0) {
      // A line longer than the whole window: show part of it.
      const part = sliceToBytes(full, from, Math.max(1, room));
      shown.push(`${prefix}${part}`);
      next = { startLine: line, startChar: from + part.length };
      note = `line ${line} continues past this window (it is ${full.length} characters long)`;
    } else {
      next = { startLine: line, startChar: 0 };
    }
    break;
  }
  const endLine = next === null ? totalLines : next.startChar > 0 ? line : line - 1;
  return {
    text: shown.join('\n'),
    window: {
      startLine,
      endLine,
      totalLines,
      totalBytes,
      ...(startChar > 0 ? { startChar } : {}),
      next,
      ...(matchLines !== undefined ? { matchLines } : {}),
      ...(note !== undefined ? { note } : {}),
    },
  };
}

/**
 * The bytes a tool reply adds to the conversation: the reply is serialized
 * as the tool_result's string content, and that string is serialized again
 * inside the conversation the adapter measures, so escaping counts twice.
 */
export const conversationBytesOf = (reply: unknown): number =>
  bytesOf(JSON.stringify(JSON.stringify(reply ?? null)));

/**
 * The room one launch's tool replies may use, shared by the tools of one
 * runtime. The dispatcher resets it before each launch (launches run one at
 * a time) to what that launch's conversation can still hold.
 */
export class ReplyAllowance {
  private left: number;
  constructor(private readonly defaultBytes: number = Number.POSITIVE_INFINITY) {
    this.left = defaultBytes;
  }
  /** Start a launch with `bytes` of room for tool replies. */
  reset(bytes: number = this.defaultBytes): void {
    this.left = Math.max(0, Math.floor(bytes));
  }
  remaining(): number {
    return this.left;
  }
  spend(bytes: number): void {
    this.left = Math.max(0, this.left - bytes);
  }
}

/**
 * Build a windowed reply that fits both the window size and the launch's
 * remaining reply allowance. `make` turns a window into the full reply; the
 * window is shrunk until the encoded reply fits, then the allowance is
 * charged with what the reply adds to the conversation.
 */
export function fitWindowedReply<T>(
  text: string,
  request: WindowRequest,
  options: { windowBytes: number; allowance?: ReplyAllowance },
  make: (part: { text: string; window: TextWindow }) => T,
): T {
  const allowance = options.allowance;
  let budget = options.windowBytes;
  // A reply with text keeps room for one later "no room left" reply, so the
  // replies never add up past the allowance.
  const roomForText = (): number =>
    allowance === undefined ? Number.POSITIVE_INFINITY : allowance.remaining() - NOTE_RESERVE_BYTES;
  if (allowance !== undefined) {
    // Escaping inflates text by roughly a third twice over; start below the
    // remaining room and shrink until the encoded reply fits.
    budget = Math.min(budget, Math.floor(Math.max(0, roomForText()) / 1.8));
  }
  let reply = make(windowText(text, request, budget));
  if (allowance !== undefined) {
    for (
      let tries = 0;
      tries < 8 && budget >= MIN_USEFUL_WINDOW_BYTES && conversationBytesOf(reply) > roomForText();
      tries += 1
    ) {
      budget = Math.floor(budget * 0.7);
      reply = make(windowText(text, request, budget));
    }
    allowance.spend(conversationBytesOf(reply));
  }
  return reply;
}
