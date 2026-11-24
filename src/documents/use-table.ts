/**
 * PB-059: read a zoning ordinance's use table (land use × zone column → permit
 * code) by the position of its text on the page. PB-020's text extraction keeps
 * reading order only, so a row's codes lose their columns ("Plant Nurseries D"
 * does not say which zone the D is under). Positions, and the table's own drawn
 * row lines, keep them.
 */
import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';

export interface PositionedItem {
  str: string;
  /** Left edge and baseline, in PDF points from the page's bottom-left. */
  x: number;
  y: number;
  width: number;
  fontName: string;
}

export interface PositionedPage {
  page: number;
  items: PositionedItem[];
  /** Baselines of thin horizontal rules drawn on the page, top first. */
  rules: { y: number; x0: number; x1: number }[];
}

export interface UseTableRow {
  page: number;
  /** The land use as printed, its lines joined. */
  use: string;
  /** Zone column → permit code; a column absent here is blank (use not allowed). */
  codes: Record<string, string>;
}

export interface UseTableReading {
  rows: UseTableRow[];
  /** Pages the table's title appears on, in order. */
  pages: number[];
  /** Anything the reader could not place. A non-empty list means the reading is not trustworthy. */
  refusals: string[];
}

export interface UseTableSpec {
  /** The table title as printed, e.g. "TABLE 2-2". */
  title: string;
  /** The zone column headings as printed, left to right. */
  columns: readonly string[];
  /** Permit codes the table's key defines, with their meanings. */
  codes: Readonly<Record<string, string>>;
  /** Where the key starts; nothing below it on a page is a table row. */
  keyHeading: string;
}

/** A code centred more than this far from every column heading is not placed. */
const COLUMN_TOLERANCE = 12;
/** Text on one line differs in baseline by less than this (superscripts sit ~3pt high). */
const SAME_LINE = 4;

const centre = (item: PositionedItem): number => item.x + item.width / 2;

/** Join one row's label items into text, closing gaps a superscript or a split run leaves. */
function joinLabel(items: PositionedItem[]): string {
  const lines: PositionedItem[][] = [];
  for (const item of [...items].sort((a, b) => b.y - a.y || a.x - b.x)) {
    const line = lines.find((candidate) => Math.abs(candidate[0]!.y - item.y) < SAME_LINE);
    if (line === undefined) lines.push([item]);
    else line.push(item);
  }
  return lines
    .map((line) => {
      const sorted = line.sort((a, b) => a.x - b.x);
      let text = '';
      let end = -Infinity;
      for (const item of sorted) {
        text += text !== '' && item.x - end > 1 ? ` ${item.str}` : item.str;
        end = item.x + item.width;
      }
      return text;
    })
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Read every page carrying the table's title. Rows are the bands between the
 * table's drawn row lines; a band whose label is in the title's (bold) font, or
 * that has no codes, is a heading or a use allowed in no listed zone.
 */
export function readUseTable(
  pages: readonly PositionedPage[],
  spec: UseTableSpec,
): UseTableReading {
  const rows: UseTableRow[] = [];
  const tablePages: number[] = [];
  const refusals: string[] = [];
  const codes = new Set(Object.keys(spec.codes));

  for (const page of pages) {
    const items = page.items.filter((item) => item.str.trim() !== '');
    const title = items.find((item) => item.str.trim() === spec.title);
    if (title === undefined) continue;
    tablePages.push(page.page);
    const where = `page ${page.page}`;

    const headings = spec.columns.map((column) => ({
      column,
      item: items.find((item) => item.str.trim() === column && item.fontName === title.fontName),
    }));
    const missing = headings.filter((heading) => heading.item === undefined);
    if (missing.length > 0) {
      refusals.push(`${where}: no column heading ${missing.map((m) => m.column).join(', ')}`);
      continue;
    }
    const columns = headings.map(({ column, item }) => ({ column, x: centre(item!) }));
    const top = Math.min(...headings.map(({ item }) => item!.y)) - 2;
    const key = items.find((item) => item.str.trim().startsWith(spec.keyHeading));
    const bottom = key !== undefined ? key.y + 2 : 0;
    const labelRight = columns[0]!.x - 2 * COLUMN_TOLERANCE;
    const codesRight = columns.at(-1)!.x + 2 * COLUMN_TOLERANCE;

    // A row line crosses the zone columns; a table may draw it as one segment per cell.
    const lines = page.rules
      .filter((rule) => rule.x0 <= columns[0]!.x && rule.x1 >= columns[0]!.x)
      .filter((rule) => rule.y < top && rule.y > bottom)
      .map((rule) => rule.y)
      .sort((a, b) => b - a)
      .filter((y, index, all) => index === 0 || all[index - 1]! - y > 1);
    if (lines.length < 2) {
      refusals.push(`${where}: the table has no drawn row lines to separate its rows`);
      continue;
    }

    const bands = new Map<number, { label: PositionedItem[]; codes: PositionedItem[] }>();
    for (const item of items) {
      if (item.y >= top || item.y <= bottom) continue;
      const index = lines.findIndex((y) => y < item.y);
      // Above the first line is the column heading; below the last is not a row.
      if (index <= 0) continue;
      const band = bands.get(index) ?? { label: [], codes: [] };
      bands.set(index, band);
      const text = item.str.trim();
      if (centre(item) < labelRight) band.label.push(item);
      else if (codes.has(text) && centre(item) <= codesRight) band.codes.push(item);
      else if (centre(item) <= codesRight) {
        refusals.push(`${where}: "${text}" sits in the zone columns but is not a permit code`);
      }
      // Right of the zone columns is the "See Section" reference column.
    }

    for (const [, band] of [...bands].sort((a, b) => a[0] - b[0])) {
      if (band.label.length === 0) {
        if (band.codes.length > 0) refusals.push(`${where}: permit codes with no land use`);
        continue;
      }
      const heading = band.label.every((item) => item.fontName === title.fontName);
      if (heading || band.codes.length === 0) continue;
      const use = joinLabel(band.label);
      const placed: Record<string, string> = {};
      for (const code of band.codes) {
        const nearest = columns
          .map((column) => ({ ...column, distance: Math.abs(column.x - centre(code)) }))
          .sort((a, b) => a.distance - b.distance)[0]!;
        if (nearest.distance > COLUMN_TOLERANCE) {
          refusals.push(`${where}: a code for "${use}" is under no zone column`);
        } else if (placed[nearest.column] !== undefined) {
          refusals.push(`${where}: "${use}" has two codes under ${nearest.column}`);
        } else {
          placed[nearest.column] = code.str.trim();
        }
      }
      rows.push({ page: page.page, use, codes: placed });
    }
  }
  if (tablePages.length === 0) refusals.push(`no page carries the title "${spec.title}"`);
  return { rows, pages: tablePages, refusals };
}

/** Read a use table from PDF bytes already matched to their recorded SHA-256. */
export async function loadUseTable(
  bytes: Uint8Array,
  record: { recordId: string; sha256: string },
  spec: UseTableSpec,
): Promise<LoadedUseTable> {
  const pages = await readPositionedPages(bytes, (_page, items) =>
    items.some((item) => item.str.trim() === spec.title),
  );
  return { ...record, spec, reading: readUseTable(pages, spec) };
}

/** A use table read from a saved, hash-checked file. */
export interface LoadedUseTable {
  /** The saved file's manifest ID and recorded SHA-256. */
  recordId: string;
  sha256: string;
  spec: UseTableSpec;
  reading: UseTableReading;
}

/** One list item: the use, its code, and what the code means. */
export function useTableItem(
  row: UseTableRow,
  column: string,
  spec: UseTableSpec,
): string | undefined {
  const code = row.codes[column];
  if (code === undefined) return undefined;
  return `${row.use}: ${code} (${spec.codes[code] ?? 'see the table key'})`;
}

/** Where a list item was read, precise enough to read it again. */
export const useTableLocator = (spec: UseTableSpec, row: UseTableRow, column: string): string =>
  `${spec.title}, page ${row.page}, column ${column}, row "${row.use}"`;

export function parseUseTableLocator(
  locator: string,
): { title: string; page: number; column: string; use: string } | undefined {
  const match = /^(.+?), page ([1-9][0-9]*), column (\S+), row "(.+)"$/.exec(locator.trim());
  if (match === null) return undefined;
  return { title: match[1]!, page: Number(match[2]), column: match[3]!, use: match[4]! };
}

/** The row as printed, every column shown, for the evidence's supporting passage. */
export const useTableRowText = (spec: UseTableSpec, row: UseTableRow): string =>
  `${spec.title}, page ${row.page}: "${row.use}" — ` +
  spec.columns.map((column) => `${column} ${row.codes[column] ?? '(blank)'}`).join(', ');

/**
 * The column a zoning district reads from: its own heading, or the heading it
 * extends with a size suffix (AE20 → AE). Undefined when none or several fit.
 */
export function useTableColumnFor(
  district: string,
  columns: readonly string[],
): string | undefined {
  const plain = district.trim().toUpperCase();
  if (columns.includes(plain)) return plain;
  const fits = columns.filter(
    (column) => plain.startsWith(column) && /^-?\d+$/.test(plain.slice(column.length)),
  );
  return fits.length === 1 ? fits[0] : undefined;
}

/**
 * Text, positions, and horizontal rules of the pages `keep` accepts from their
 * text. Callers pass bytes they have already matched to a recorded SHA-256;
 * nothing is fetched and no PDF action runs.
 */
export async function readPositionedPages(
  bytes: Uint8Array,
  keep: (page: number, items: readonly PositionedItem[]) => boolean,
): Promise<PositionedPage[]> {
  const loading = getDocument({
    data: bytes.slice(),
    stopAtErrors: true,
    useWorkerFetch: false,
    useSystemFonts: false,
    disableFontFace: true,
    useWasm: false,
    verbosity: 0,
  });
  try {
    const pdf = await loading.promise;
    const pages: PositionedPage[] = [];
    for (let number = 1; number <= pdf.numPages; number++) {
      const page = await pdf.getPage(number);
      const content = await page.getTextContent({ disableNormalization: true });
      const items: PositionedItem[] = [];
      for (const item of content.items) {
        if (!('str' in item)) continue;
        items.push({
          str: item.str,
          x: item.transform[4] as number,
          y: item.transform[5] as number,
          width: item.width,
          fontName: item.fontName,
        });
      }
      if (!keep(number, items)) {
        page.cleanup();
        continue;
      }
      const rules: PositionedPage['rules'] = [];
      const operators = await page.getOperatorList();
      operators.fnArray.forEach((op, index) => {
        if (op !== OPS.constructPath) return;
        const box = (operators.argsArray[index] as unknown[])[2] as ArrayLike<number> | undefined;
        if (box === undefined || box.length < 4) return;
        const [x0, y0, x1, y1] = [box[0]!, box[1]!, box[2]!, box[3]!];
        if (y1 - y0 < 1.5 && x1 - x0 > 20) rules.push({ y: y0, x0, x1 });
      });
      pages.push({ page: number, items, rules });
      page.cleanup();
    }
    return pages;
  } finally {
    await loading.destroy();
  }
}
