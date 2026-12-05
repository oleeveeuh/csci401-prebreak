/**
 * Code review fix: pages in a legacy encoding are read as their encoding,
 * the same way by the fetch tool, the workspace reader, and extraction, so a
 * quoted passage from such a page can be verified.
 */
import { describe, expect, it } from 'vitest';
import { decodeTextBytes } from '../../src/documents/text-decoding.js';

const latin1 = (text: string) => Buffer.from(text, 'latin1');

describe('decodeTextBytes', () => {
  it('reads UTF-8, with or without a byte-order mark', () => {
    expect(decodeTextBytes(Buffer.from('Zone résidentielle'))).toEqual({
      text: 'Zone résidentielle',
      encoding: 'utf-8',
    });
    expect(decodeTextBytes(Buffer.from('﻿Zone', 'utf8'))?.text).toBe('Zone');
  });

  it('reads UTF-16 by its byte-order mark', () => {
    const bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Zone é', 'utf16le')]);
    expect(decodeTextBytes(bytes)).toEqual({ text: 'Zone é', encoding: 'utf-16le' });
  });

  it('reads an undeclared legacy HTML page as windows-1252', () => {
    const encoded = Buffer.from(
      [...'<!DOCTYPE html><p>Setback: 20 ft \u0097 résidentiel</p>'].map((c) => c.charCodeAt(0)),
    );
    expect(decodeTextBytes(encoded)).toEqual({
      text: '<!DOCTYPE html><p>Setback: 20 ft — résidentiel</p>',
      encoding: 'windows-1252',
    });
  });

  it('maps windows-1252 punctuation the same on every Node build', () => {
    const bytes = Buffer.concat([
      latin1('<html>'),
      Buffer.from([0x80, 0x85, 0x91, 0x92, 0x93, 0x94, 0x96, 0x97, 0x99, 0x81]),
    ]);
    expect(decodeTextBytes(bytes)?.text).toBe('<html>€…‘’“”–—™\u0081');
  });

  it('honours a legacy encoding the page declares in a meta tag', () => {
    const head = '<html><head><meta charset="shift_jis"></head><body>';
    const body = Buffer.from([0x93, 0xfa, 0x96, 0x7b]); // 日本 in Shift_JIS
    const decoded = decodeTextBytes(Buffer.concat([latin1(head), body]));
    expect(decoded?.encoding).toBe('shift_jis');
    expect(decoded?.text).toContain('日本');
    const httpEquiv = latin1(
      '<html><meta http-equiv="Content-Type" content="text/html; charset=ISO-8859-1">café',
    );
    expect(decodeTextBytes(httpEquiv)).toMatchObject({ encoding: 'windows-1252' });
    expect(decodeTextBytes(httpEquiv)?.text).toContain('café');
  });

  it('treats a page that claims UTF-8 but is not as undeclared', () => {
    const bytes = latin1('<html><meta charset="utf-8">café');
    expect(decodeTextBytes(bytes)).toMatchObject({ encoding: 'windows-1252' });
    expect(decodeTextBytes(bytes)?.text).toContain('café');
  });

  it('does not guess for non-HTML text that is not UTF-8', () => {
    expect(decodeTextBytes(Buffer.from([0xc3, 0x28]))).toBeNull();
    expect(decodeTextBytes(latin1('plain café notes'))).toBeNull();
  });
});
