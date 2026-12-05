/**
 * Whole-token value matching for verification.
 *
 * A plain substring test lets a value verify against a longer value that
 * merely contains it: "1" inside "10", "R-1" inside "R-10", "R" inside "PR
 * overlay". Every containment test the verifier makes goes through here
 * instead: the value must stand as its own token in the text, so the
 * characters on either side may not continue it (a letter or digit, or a
 * hyphen, period, or comma that joins it to a letter or digit).
 *
 * Both arguments are expected already normalized by the caller (the
 * verifier's `normalizeQuoted`); matching is exact on the characters given.
 */

const isWordChar = (char: string | undefined): boolean =>
  char !== undefined && /[\p{L}\p{N}]/u.test(char);

/** Characters that join two word characters into one token ("R-10", "1.5", "10,000"). */
const JOINERS = new Set(['-', '.', ',', '/']);

/** True when `text[index]` is a boundary-breaking continuation of a token. */
function continuesBefore(text: string, start: number): boolean {
  const prev = text[start - 1];
  if (isWordChar(prev)) return true;
  return prev !== undefined && JOINERS.has(prev) && isWordChar(text[start - 2]);
}

function continuesAfter(text: string, end: number): boolean {
  const next = text[end];
  if (isWordChar(next)) return true;
  return next !== undefined && JOINERS.has(next) && isWordChar(text[end + 1]);
}

/**
 * True when `value` occurs in `text` as a whole token (or run of tokens).
 * An empty value never matches. Edges of the value that are not word
 * characters (a quotation's punctuation) need no boundary on that side.
 */
export function containsValue(text: string, value: string): boolean {
  if (value === '') return false;
  const guardStart = isWordChar(value[0]);
  const guardEnd = isWordChar(value[value.length - 1]);
  for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, at + 1)) {
    const end = at + value.length;
    if (guardStart && continuesBefore(text, at)) continue;
    if (guardEnd && continuesAfter(text, end)) continue;
    return true;
  }
  return false;
}

/** True when `text` and `value` are equal, or `value` is a whole token of `text`. */
export function carriesValue(text: string, value: string): boolean {
  return text === value || containsValue(text, value);
}

const NUMBER_TOKEN = /\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?/gu;

/**
 * True when `text` states the number `value` as one of its own numbers.
 * Thousands separators are read ("10,000" is 10000); a number inside a
 * longer number or token is not ("1" in "10" or "1.5", "10" in "R-10").
 * A minus sign counts only when it is not a hyphen joined to a word.
 */
export function containsNumber(text: string, value: number): boolean {
  if (!Number.isFinite(value)) return false;
  for (const match of text.matchAll(NUMBER_TOKEN)) {
    const start = match.index;
    const end = start + match[0].length;
    if (continuesAfter(text, end)) continue;
    const negative = text[start - 1] === '-' && !isWordChar(text[start - 2]);
    if (!negative && continuesBefore(text, start)) continue;
    const magnitude = Number(match[0].replace(/,/g, ''));
    if ((negative ? -magnitude : magnitude) === value) return true;
  }
  return false;
}
