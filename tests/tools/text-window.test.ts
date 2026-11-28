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
  windowText,
} from '../../src/tools/text-window.js';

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
