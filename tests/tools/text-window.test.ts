/**
 * PB-069: bounded windows for the research tools' replies. Line numbers are
 * extraction's own; a window never exceeds its byte size; a line longer
 * than a window is paged by character; `find` jumps to a match; and the
 * per-launch reply allowance shrinks replies and then says it is spent.
 */
import { describe, expect, it } from 'vitest';
import { Buffer } from 'node:buffer';
import {
  conversationBytesOf,
  fitWindowedReply,
  ReplyAllowance,
  splitLines,
  textHasFindMatch,
  windowText,
} from '../../src/tools/text-window.js';
import { selectPdfPage } from '../../src/documents/captured-pdf.js';

const lines = (count: number, width = 40) =>
  Array.from({ length: count }, (_, i) => `line ${i + 1} `.padEnd(width, 'x')).join('\n');

describe('PB-069: text windows', () => {
  it('numbers lines as extraction does and stays within the window size', () => {
    const text = lines(500);
    const { text: shown, window } = windowText(text, {}, 1_000);
    expect(Buffer.byteLength(shown, 'utf8')).toBeLessThanOrEqual(1_000);
    expect(shown.split('\n')[0]).toBe(`1\t${splitLines(text)[0]}`);
    expect(window).toMatchObject({
      startLine: 1,
      totalLines: 500,
      totalBytes: Buffer.byteLength(text),
    });
    expect(window.next).toEqual({ startLine: window.endLine + 1, startChar: 0 });
    // The next window starts where this one ended.
    const second = windowText(text, { startLine: window.next!.startLine }, 1_000);
    expect(second.text.split('\n')[0]?.startsWith(`${window.endLine + 1}\t`)).toBe(true);
  });

  it('counts CR LF, CR, and blank lines exactly as extraction splits them', () => {
    const text = 'a\r\nb\rc\n\nd';
    const { text: shown, window } = windowText(text, {}, 1_000);
    expect(shown).toBe('1\ta\n2\tb\n3\tc\n4\t\n5\td');
    expect(window.totalLines).toBe(5);
    expect(window.next).toBeNull();
  });

  it('pages a line longer than the window by character', () => {
    const long = 'z'.repeat(5_000);
    const first = windowText(`head\n${long}`, { startLine: 2 }, 1_000);
    expect(first.window.next).toMatchObject({ startLine: 2 });
    const startChar = first.window.next!.startChar;
    expect(startChar).toBeGreaterThan(0);
    const second = windowText(`head\n${long}`, { startLine: 2, startChar }, 1_000);
    expect(second.window.startChar).toBe(startChar);
    expect(first.text.length + second.text.length).toBeGreaterThan(1_900);
  });

  it('jumps to the first line containing a phrase and lists the matches', () => {
    const text = `${lines(300)}\nThe parcel is zoned R-2.\n${lines(10)}\nzoned again`;
    const { text: shown, window } = windowText(text, { find: 'ZONED' }, 600);
    expect(window.matchLines).toEqual([301, 312]);
    expect(shown).toContain('301\tThe parcel is zoned R-2.');
    expect(window.startLine).toBe(299);
    const none = windowText(text, { find: 'not there' }, 600);
    expect(none.window.matchLines).toEqual([]);
    expect(none.text).toBe('');
  });

  it('fits replies to the launch allowance and says when it is spent', () => {
    const allowance = new ReplyAllowance();
    allowance.reset(9_000);
    const text = lines(2_000);
    type Reply = { outcome: string; text: string; window: { note?: string | undefined } };
    const replies: Reply[] = [];
    for (let i = 0; i < 20; i += 1) {
      replies.push(
        fitWindowedReply(text, {}, { windowBytes: 4_000, allowance }, (part) => ({
          outcome: 'read',
          ...part,
        })),
      );
      if (replies.at(-1)!.text === '') break;
    }
    const spent = replies.reduce((sum, reply) => sum + conversationBytesOf(reply), 0);
    expect(spent).toBeLessThanOrEqual(9_000);
    expect(replies.length).toBeGreaterThan(1);
    const last = replies.at(-1)!;
    expect(last.text).toBe('');
    expect(last.window.note).toMatch(/no room left/);
  });
});

/**
 * Code review fix: whenever `find` reports a match, the window shows the
 * matched text on its numbered line, or the note says it could not.
 */
describe('find: the window holds the match', () => {
  /** The shown row for `line`, without its number. */
  const row = (shown: string, line: number): string | undefined =>
    shown
      .split('\n')
      .find((r) => r.startsWith(`${line}\t`))
      ?.slice(`${line}\t`.length);

  it('drops context lines rather than the match when context fills the window', () => {
    const context = 'c'.repeat(290);
    const text = `${'short\n'.repeat(10)}${context}\n${context}\nThe parcel is zoned R-2.\ntail`;
    const { text: shown, window } = windowText(text, { find: 'zoned' }, 600);
    expect(window.matchLines).toEqual([13]);
    expect(row(shown, 13)).toBe('The parcel is zoned R-2.');
    expect(Buffer.byteLength(shown, 'utf8')).toBeLessThanOrEqual(600);
    expect(window.startLine).toBe(12);
    expect(window.note).toBeUndefined();
  });

  it('pages into a match line that fits the window only without its number', () => {
    const matchLine = `${'a'.repeat(395)}zoned`;
    const text = `one\ntwo\nthree\nfour\n${matchLine}`;
    const { text: shown, window } = windowText(text, { find: 'zoned' }, 400);
    expect(window.matchLines).toEqual([5]);
    expect(row(shown, 5)).toMatch(/zoned$/);
    expect(window.startLine).toBe(5);
    expect(window.startChar).toBeGreaterThan(0);
    expect(window.note).toMatch(/line 5 at characters 395-400; .* shows only characters/);
  });

  it('counts context in bytes when the long line is multi-byte', () => {
    const line = `${'é'.repeat(3_000)} zoned R-2 ${'é'.repeat(3_000)}`;
    const { text: shown, window } = windowText(`head\n${line}`, { find: 'ZONED' }, 300);
    expect(window.matchLines).toEqual([2]);
    expect(row(shown, 2)).toContain(' zoned');
    expect(Buffer.byteLength(shown, 'utf8')).toBeLessThanOrEqual(300);
  });

  it('positions by the shown line, not the lower-cased one, when lower-casing lengthens it', () => {
    // "İ" lower-cases to two characters, so an offset in the lower-cased
    // line runs past the match in the line shown.
    const line = `${'İ'.repeat(1_000)}zoned R-2${'x'.repeat(5_000)}`;
    const { text: shown, window } = windowText(line, { find: 'zoned' }, 1_000);
    expect(row(shown, 1)).toContain('zoned R-2');
    expect(window.note).toMatch(/line 1 at characters 1000-1005/);
  });

  it('matches a capital sigma the same in the phrase and the text', () => {
    const { text: shown, window } = windowText('ΟΔΟΣΑ 12', { find: 'ΟΔΟΣ' }, 1_000);
    expect(window.matchLines).toEqual([1]);
    expect(row(shown, 1)).toBe('ΟΔΟΣΑ 12');
  });

  it('starts at a match longer than the window and says the rest is in next', () => {
    const phrase = '漢'.repeat(200);
    const line = `${'x'.repeat(2_000)}${phrase}${'y'.repeat(2_000)}`;
    const { text: shown, window } = windowText(line, { find: phrase }, 300);
    expect(window.startChar).toBe(2_000);
    expect(row(shown, 1)!.startsWith('漢')).toBe(true);
    expect(window.note).toMatch(/longer than this window/);
    expect(window.next).toMatchObject({ startLine: 1 });
  });

  it('says a phrase occurs only across a line break, and a PDF page is not chosen for it', () => {
    const text = 'The parcel is\nzoned R-2.';
    const { window } = windowText(text, { find: 'is zoned' }, 1_000);
    expect(window.matchLines).toEqual([]);
    expect(window.note).toMatch(/only across a line break/);
    expect(textHasFindMatch(text, 'is zoned')).toBe(false);
    expect(textHasFindMatch(text, 'IS')).toBe(true);
    // A phrase holding the line break itself matched a page's whole text, so
    // the page was chosen and its window then had no line with the match.
    const pages = {
      status: 'text' as const,
      documentId: 'doc',
      pages: [
        { page: 1, outcome: 'success', text },
        { page: 2, outcome: 'success', text: 'The parcel is zoned R-2.' },
      ],
    };
    expect(selectPdfPage(pages, { find: 'is\nzoned' }).pdf).toMatchObject({
      page: null,
      matchPages: [],
    });
    expect(windowText(text, { find: 'is\nzoned' }, 1_000).window.note).toMatch(
      /only across a line break/,
    );
    expect(selectPdfPage(pages, { find: 'is zoned' }).pdf).toMatchObject({
      page: 2,
      matchPages: [2],
    });
  });

  it('keeps the match when the launch allowance shrinks the window', () => {
    const context = 'c'.repeat(210);
    const text = `${lines(50)}\n${context}\n${context}\nThe parcel is zoned R-2.\n${lines(50)}`;
    for (const room of [1_400, 1_200, 1_100]) {
      const allowance = new ReplyAllowance();
      allowance.reset(room);
      const reply = fitWindowedReply(
        text,
        { find: 'zoned' },
        { windowBytes: 4_000, allowance },
        (part) => ({ outcome: 'read', ...part }),
      );
      expect(reply.window.matchLines).toEqual([53]);
      expect(row(reply.text, 53)).toBe('The parcel is zoned R-2.');
    }
    // With almost no room the reply says the match exists but cannot be shown.
    const spent = new ReplyAllowance();
    spent.reset(700);
    const empty = fitWindowedReply(
      text,
      { find: 'zoned' },
      { windowBytes: 4_000, allowance: spent },
      (part) => part,
    );
    expect(empty.text).toBe('');
    expect(empty.window.note).toMatch(/find matched line 53 \(see matchLines\), but it cannot be/);
  });

  it('shows the start of the match at every window size', () => {
    const texts = [
      `${'c'.repeat(300)}\n${'é'.repeat(250)}\n${'İ'.repeat(90)} Zoned ${'d'.repeat(400)}`,
      `a\nb\n${'漢'.repeat(500)}zoned${'漢'.repeat(500)}\nz`,
      `${'x'.repeat(190)}\n${'y'.repeat(190)}\n${'w'.repeat(180)}zoned`,
    ];
    for (const text of texts) {
      for (let size = 200; size <= 1_500; size += 17) {
        const { text: shown, window } = windowText(text, { find: 'ZONED' }, size);
        expect(Buffer.byteLength(shown, 'utf8')).toBeLessThanOrEqual(size);
        const line = window.matchLines![0]!;
        expect(row(shown, line)?.toLowerCase()).toContain('zoned');
      }
    }
  });
});
