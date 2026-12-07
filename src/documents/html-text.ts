/**
 * The readable text of an HTML page, by one deterministic rule shared by
 * every reader of fetched or captured text: the `web_fetch` reply, the
 * `read` tool, and document extraction (which claim verification checks).
 *
 * Before, a fetched page reached the model as raw markup: a 4,000-byte
 * window of a real municipal page was mostly `<head>`, scripts and styles,
 * so the agent paged through markup instead of the text it cites. Every
 * reader now applies the same conversion to the same decoded text, so the
 * line a window shows as `<n>` is the `line:<n>` segment verification
 * resolves. The stored bytes (and their hashes) are never changed: the
 * conversion is a view, recomputed from the bytes each time.
 *
 * The rule:
 *   - a text is HTML when, after a byte-order mark, whitespace, comments,
 *     and an XML prolog, it starts with `<!doctype html`, `<html`, `<head`,
 *     or `<body` (the bytes are all a captured page keeps, so the rule never
 *     looks at a content type); other text is returned unchanged;
 *   - comments, `<head>`, `<script>`, `<style>`, `<noscript>`,
 *     `<template>`, `<svg>`, `<iframe>`, and `<object>` are dropped with
 *     their content;
 *   - block elements and `<br>` become line breaks, table cells a space;
 *   - character references (named and numeric) are decoded in text only;
 *   - runs of whitespace collapse to one space (newlines kept inside
 *     `<pre>`), each line is trimmed, and blank lines are dropped.
 */

/** Elements dropped together with everything inside them. */
const DROPPED_ELEMENTS = [
  'script',
  'style',
  'noscript',
  'template',
  'svg',
  'iframe',
  'object',
] as const;

/** Elements that start and end a line. */
const BLOCK_ELEMENTS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'body',
  'caption',
  'center',
  'dd',
  'details',
  'dialog',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hgroup',
  'hr',
  'html',
  'legend',
  'li',
  'main',
  'nav',
  'ol',
  'option',
  'p',
  'pre',
  'section',
  'summary',
  'table',
  'tbody',
  'tfoot',
  'thead',
  'tr',
  'ul',
]);

/** Elements whose text keeps its own line breaks. */
const PREFORMATTED = new Set(['pre', 'textarea', 'listing', 'plaintext']);

/** Named character references decoded; any other name is left as written. */
const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  shy: '',
  zwnj: '',
  zwj: '',
  copy: '©',
  reg: '®',
  trade: '™',
  sect: '§',
  para: '¶',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  sbquo: '‚',
  ldquo: '“',
  rdquo: '”',
  bdquo: '„',
  laquo: '«',
  raquo: '»',
  bull: '•',
  middot: '·',
  deg: '°',
  plusmn: '±',
  times: '×',
  divide: '÷',
  frac12: '½',
  frac14: '¼',
  frac34: '¾',
  sup1: '¹',
  sup2: '²',
  sup3: '³',
  micro: 'µ',
  cent: '¢',
  pound: '£',
  euro: '€',
  yen: '¥',
  le: '≤',
  ge: '≥',
  ne: '≠',
  asymp: '≈',
  minus: '−',
  prime: '′',
  Prime: '″',
  dagger: '†',
  Dagger: '‡',
  iexcl: '¡',
  iquest: '¿',
};

/** Leading material that may precede the first tag of an HTML document. */
// `\s` covers a byte-order mark (U+FEFF).
const LEADING_NOISE = /^(?:\s+|<!--[\s\S]*?-->|<\?xml[^>]*\?>)*/u;
const HTML_DOCUMENT_START = /^<(?:!doctype\s+html|html|head|body)\b/iu;

/** Whether `text` is an HTML document by the rule above. */
export function looksLikeHtml(text: string): boolean {
  const rest = text.slice(0, 64 * 1024).replace(LEADING_NOISE, '');
  return HTML_DOCUMENT_START.test(rest);
}

/** One decoded character reference, or the reference as written. */
function decodeReference(whole: string, body: string): string {
  if (body.startsWith('#')) {
    const hex = body[1] === 'x' || body[1] === 'X';
    const code = parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
    if (!Number.isFinite(code)) return whole;
    // NUL, surrogates and values past Unicode become U+FFFD, as browsers do.
    if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '�';
    return String.fromCodePoint(code);
  }
  return NAMED_ENTITIES[body] ?? whole;
}

/** Decode character references in a text run (never in markup). */
export function decodeHtmlEntities(text: string): string {
  return text.replace(
    /&(#[0-9]{1,8}|#[xX][0-9a-fA-F]{1,7}|[A-Za-z][A-Za-z0-9]{1,31});/g,
    (whole, body: string) => decodeReference(whole, body),
  );
}

/** Remove the dropped elements (and an unterminated one's rest) and comments. */
function dropHidden(html: string): string {
  let text = html.replace(/<!--[\s\S]*?(?:-->|$)/g, '');
  // The head ends at </head> or, when its end tag is omitted, at <body.
  text = text.replace(/<head\b[^>]*>[\s\S]*?(?:<\/head\s*>|(?=<body\b)|$)/gi, '');
  for (const name of DROPPED_ELEMENTS) {
    text = text.replace(new RegExp(`<${name}\\b[^>]*>[\\s\\S]*?(?:<\\/${name}\\s*>|$)`, 'gi'), '');
  }
  // Declarations and processing instructions carry no text.
  return text.replace(/<![^>]*>|<\?[^>]*>/g, '');
}

/** A tag, with quoted attribute values allowed to contain `>`. */
const TAG = /<(\/?)([A-Za-z][A-Za-z0-9:-]*)(?:[^>"']|"[^"]*"|'[^']*')*>/g;

/** The readable text of an HTML document by the rule above. */
export function htmlToText(html: string): string {
  const source = dropHidden(html);
  let out = '';
  let preDepth = 0;
  let last = 0;
  const emitText = (raw: string) => {
    if (raw === '') return;
    // Stray `<` that does not open a tag stays as text.
    const decoded = decodeHtmlEntities(raw);
    out += preDepth > 0 ? decoded.replace(/\r\n|\r/g, '\n') : decoded.replace(/\s+/g, ' ');
  };
  for (const match of source.matchAll(TAG)) {
    emitText(source.slice(last, match.index));
    last = match.index + match[0].length;
    const closing = match[1] === '/';
    const name = match[2]!.toLowerCase();
    if (PREFORMATTED.has(name)) {
      preDepth = Math.max(0, preDepth + (closing ? -1 : 1));
      out += '\n';
    } else if (BLOCK_ELEMENTS.has(name) || name === 'br') {
      out += '\n';
    } else if (name === 'td' || name === 'th') {
      out += ' ';
    }
  }
  emitText(source.slice(last));
  // Blank lines are dropped: whitespace between block tags would otherwise
  // leave one between every pair of blocks, halving what a window shows.
  return out
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line !== '')
    .join('\n');
}

/**
 * The text every reader shows and extraction segments: decoded text, with
 * an HTML document converted by `htmlToText`. `html` says whether it was.
 */
export function readableText(decoded: string): { text: string; html: boolean } {
  return looksLikeHtml(decoded)
    ? { text: htmlToText(decoded), html: true }
    : { text: decoded, html: false };
}
