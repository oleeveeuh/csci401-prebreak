/**
 * PB-059 tests: reading a use table by text position. Synthetic pages pin the
 * row and column rules; the saved Article 2 PDF (kept in git) pins the reading
 * the Sanger case relies on.
 */
import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import {
  parseUseTableLocator,
  readUseTable,
  useTableColumnFor,
  useTableItem,
  useTableLocator,
  type PositionedItem,
  type PositionedPage,
  type UseTableSpec,
} from '../../src/documents/use-table.js';
import { SANGER_USE_TABLE_SPEC, sangerUseTable } from '../../src/evaluation/sanger-resolvers.js';

const SPEC: UseTableSpec = {
  title: 'TABLE X',
  columns: ['AE', 'AL'],
  codes: { P: 'permitted use', C: 'conditional use permit required' },
  keyHeading: 'Key to Permit Requirements',
};

const BOLD = 'f2';
const PLAIN = 'f1';
const item = (str: string, x: number, y: number, fontName = PLAIN, width = str.length * 5) =>
  ({ str, x, y, width, fontName }) satisfies PositionedItem;
/** The AE column is centred at 255, AL at 315. */
const code = (str: string, column: 'AE' | 'AL', y: number) =>
  item(str, (column === 'AE' ? 255 : 315) - str.length * 2.5, y);

function page(
  body: PositionedItem[],
  ruleYs: number[],
  extra: PositionedItem[] = [],
): PositionedPage {
  return {
    page: 7,
    items: [
      item('TABLE X', 270, 720, BOLD),
      item('AE', 250, 640, BOLD, 10),
      item('AL', 310, 640, BOLD, 10),
      ...body,
      ...extra,
    ],
    rules: ruleYs.map((y) => ({ y, x0: 86, x1: 527 })),
  };
}

describe('PB-059: readUseTable', () => {
  it('reads each row between drawn lines, placing codes by column', () => {
    const reading = readUseTable(
      [
        page(
          [
            item('Crop Production', 90, 600),
            code('P', 'AE', 600),
            code('P', 'AL', 600),
            item('Golf Courses', 90, 585),
            code('C', 'AL', 585),
          ],
          [630, 595, 580],
        ),
      ],
      SPEC,
    );
    expect(reading.refusals).toEqual([]);
    expect(reading.pages).toEqual([7]);
    expect(reading.rows).toEqual([
      { page: 7, use: 'Crop Production', codes: { AE: 'P', AL: 'P' } },
      { page: 7, use: 'Golf Courses', codes: { AL: 'C' } },
    ]);
  });

  it('joins a multi-line label, an inline bold word, and a raised superscript', () => {
    const reading = readUseTable(
      [
        page(
          [
            item('Feedlots (Does', 90, 610, PLAIN, 60),
            item('NOT', 152, 610, BOLD, 18),
            item('exceed', 172, 610, PLAIN, 30),
            item('500 cattle)', 90, 599),
            code('P', 'AE', 604),
            item('Mobile Home (If 2', 90, 580, PLAIN, 60),
            item('nd', 150, 583, PLAIN, 8),
            item('Residence)', 90, 569),
            code('C', 'AE', 574),
          ],
          [630, 590, 560],
        ),
      ],
      SPEC,
    );
    expect(reading.refusals).toEqual([]);
    expect(reading.rows.map((row) => row.use)).toEqual([
      'Feedlots (Does NOT exceed 500 cattle)',
      'Mobile Home (If 2nd Residence)',
    ]);
  });

  it('leaves out headings and rows no listed zone allows', () => {
    const reading = readUseTable(
      [
        page(
          [
            item('Residential Uses', 90, 615, BOLD),
            item('Navigation Center', 90, 600),
            item('Single-Family Dwelling', 90, 585),
            code('P', 'AE', 585),
          ],
          [630, 610, 595, 580],
        ),
      ],
      SPEC,
    );
    expect(reading.refusals).toEqual([]);
    expect(reading.rows.map((row) => row.use)).toEqual(['Single-Family Dwelling']);
  });

  it('ignores the key below the table', () => {
    const reading = readUseTable(
      [
        page(
          [item('Apiaries', 90, 600), code('P', 'AE', 600)],
          [630, 595, 300, 280],
          [item('Key to Permit Requirements', 90, 320), item('P', 90, 290), item('C', 255, 290)],
        ),
      ],
      SPEC,
    );
    expect(reading.refusals).toEqual([]);
    expect(reading.rows).toHaveLength(1);
  });

  it('refuses what it cannot place, so a partial list is never taken as whole', () => {
    const stray = readUseTable(
      [page([item('Apiaries', 90, 600), item('X', 254, 600)], [630, 595])],
      SPEC,
    );
    expect(stray.refusals[0]).toMatch(/"X" sits in the zone columns but is not a permit code/);

    const offColumn = readUseTable(
      [page([item('Apiaries', 90, 600), item('P', 280, 600, PLAIN, 5)], [630, 595])],
      SPEC,
    );
    expect(offColumn.refusals[0]).toMatch(/under no zone column/);

    const noLines = readUseTable(
      [page([item('Apiaries', 90, 600), code('P', 'AE', 600)], [])],
      SPEC,
    );
    expect(noLines.refusals[0]).toMatch(/no drawn row lines/);

    expect(readUseTable([], SPEC).refusals).toEqual(['no page carries the title "TABLE X"']);
  });
});

describe('PB-059: columns, items, and locators', () => {
  it('maps a district to its column', () => {
    const columns = ['AE', 'AL', 'A-1', 'A-2'];
    expect(useTableColumnFor('AE20', columns)).toBe('AE');
    expect(useTableColumnFor('AE-40', columns)).toBe('AE');
    expect(useTableColumnFor('A-1', columns)).toBe('A-1');
    expect(useTableColumnFor('RS', columns)).toBeUndefined();
    expect(useTableColumnFor('AEX', columns)).toBeUndefined();
  });

  it('round-trips a locator and writes the code with its meaning', () => {
    const row = { page: 15, use: 'Single-Family Dwelling', codes: { AE: 'P' } };
    const locator = useTableLocator(SPEC, row, 'AE');
    expect(locator).toBe('TABLE X, page 15, column AE, row "Single-Family Dwelling"');
    expect(parseUseTableLocator(locator)).toEqual({
      title: 'TABLE X',
      page: 15,
      column: 'AE',
      use: 'Single-Family Dwelling',
    });
    expect(parseUseTableLocator('OBJECTID 670')).toBeUndefined();
    expect(useTableItem(row, 'AE', SPEC)).toBe('Single-Family Dwelling: P (permitted use)');
    expect(useTableItem(row, 'AL', SPEC)).toBeUndefined();
  });
});

describe('PB-059: Table 2-2 of the saved Article 2', () => {
  it('reads every page of the table with nothing refused', async () => {
    const table = await sangerUseTable(resolve('examples/evaluation/sanger-run-01'));
    const { reading } = table;
    expect(table.spec).toBe(SANGER_USE_TABLE_SPEC);
    expect(reading.refusals).toEqual([]);
    expect(reading.pages).toEqual([10, 11, 13, 15, 16]);
    const ae = reading.rows.filter((row) => row.codes.AE !== undefined);
    expect(ae).toHaveLength(100);

    const find = (use: string) => reading.rows.find((row) => row.use === use);
    expect(find('Single-Family Dwelling')).toEqual({
      page: 15,
      use: 'Single-Family Dwelling',
      codes: { AE: 'P', AL: 'P', 'A-1': 'P', 'A-2': 'P' },
    });
    expect(
      find('Cattle Dairies and Feedlot Facilities (Does NOT exceed a capacity of 500 cattle)')
        ?.codes,
    ).toEqual({ AE: 'D', 'A-1': 'D' });
    expect(find('Mobile Home, Temporary (If 2nd Residence)')?.codes.AE).toBe('D');
    expect(find('Hog/Swine Personal Use (4 max.)')?.codes).toEqual({ AE: 'P' });
    expect(find('Temporary Uses')?.codes).toEqual({ AE: 'TUP', AL: 'TUP' });
    // A row no listed zone allows, and a row blank under AE.
    expect(find('Low Barrier Navigation Center')).toBeUndefined();
    expect(find('Personal/RV Storage')?.codes.AE).toBeUndefined();
  }, 60_000);
});
