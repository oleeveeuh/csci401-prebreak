/**
 * One decoding rule for text bytes, shared by the fetch tool, the workspace
 * reader, and document extraction, so the text a model reads and quotes is
 * the text verification later matches against (code review fix).
 *
 * The rule looks only at the bytes, because a captured page keeps its bytes
 * but not its HTTP headers:
 *   1. a byte-order mark (UTF-8, UTF-16LE, UTF-16BE) decides;
 *   2. otherwise bytes that are valid UTF-8 are UTF-8;
 *   3. for HTML only (its first 1024 bytes carry a doctype, `<html>`, or a
 *      `<meta charset>`), the declared encoding;
 *   4. for HTML only, otherwise windows-1252, the web's default for legacy
 *      pages (as browsers do).
 * Other text that is not UTF-8 is not decoded (null): extraction reports it
 * corrupt, as before, rather than guessing. HTML is recognized from the
 * bytes because a captured page is stored as text, without its headers.
 *
 * Before, every reader decoded UTF-8 only: a windows-1252 page reached the
 * model with replacement characters, and extraction refused it as corrupt,
 * so none of its passages could be verified. A page whose legacy encoding
 * is declared only in its HTTP header and is not Latin-based still falls
 * back to windows-1252.
 */

export interface DecodedText {
  text: string;
  /** The WHATWG encoding name used, e.g. "utf-8" or "windows-1252". */
  encoding: string;
}

const META_CHARSET = /<meta\b[^>]*?\bcharset\s*=\s*["']?\s*([A-Za-z0-9._:-]+)/iu;

function decoderFor(label: string): TextDecoder | null {
  try {
    return new TextDecoder(label);
  } catch {
    return null;
  }
}

const HTML_START = /<(?:!doctype\s+html|html)\b/iu;

/** The encoding a page's own markup declares, when it is a usable legacy one. */
function declaredEncoding(head: string): TextDecoder | null {
  const label = META_CHARSET.exec(head)?.[1];
  if (label === undefined) return null;
  const decoder = decoderFor(label);
  // A page that claims UTF-8 (or UTF-16, which markup cannot be read as)
  // but is not valid UTF-8 is treated as undeclared, as browsers do.
  if (decoder === null || decoder.encoding === 'utf-8' || decoder.encoding.startsWith('utf-16')) {
    return null;
  }
  return decoder;
}

/** Decode text bytes by the rule above; null when the rule cannot. */
export function decodeTextBytes(bytes: Uint8Array): DecodedText | null {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { text: new TextDecoder('utf-16le').decode(bytes), encoding: 'utf-16le' };
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { text: new TextDecoder('utf-16be').decode(bytes), encoding: 'utf-16be' };
  }
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), encoding: 'utf-8' };
  } catch {
    // Not UTF-8: only HTML has a legacy rule to fall back on.
  }
  const head = new TextDecoder('windows-1252').decode(bytes.subarray(0, 1024));
  if (!HTML_START.test(head) && !META_CHARSET.test(head)) return null;
  const decoder = declaredEncoding(head) ?? new TextDecoder('windows-1252');
  return { text: decoder.decode(bytes), encoding: decoder.encoding };
}
