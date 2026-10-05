/**
 * Catalog boundary: the 139-row entitlement research catalog is produced by a
 * separate ticket. This module defines only the schema and the loader so the
 * pipeline can be built and tested against an explicitly labeled development
 * fixture without fabricating production rows.
 */
import { z } from 'zod';
import { readFileSync } from 'node:fs';
import { Id, IsoDate, Jurisdiction } from './project-input.js';

/** One row of the entitlement research catalog. */
export const CatalogRow = z.strictObject({
  rowId: Id,
  /** Stable ordinal (1..139) when production data is loaded. */
  ordinal: z.number().int().positive().optional(),
  /** Short label of what must be researched. */
  label: z.string().trim().min(1).max(256),
  /** The research question the row asks. */
  question: z.string().trim().min(1).max(4096),
  /** Jurisdictions the row applies to; ['*'] means jurisdiction-neutral. */
  jurisdictions: z.array(Jurisdiction).min(1),
  /** Specialist role that should research the row. */
  suggestedRole: z.string().trim().min(1).max(64),
  /** Row kind, for routing and reporting. */
  kind: z.enum(['zoning', 'entitlement', 'environmental', 'utility', 'fee', 'document', 'other']),
});
export type CatalogRow = z.infer<typeof CatalogRow>;

/** The catalog document as stored at coverage/catalog-139.json. */
export const CatalogDocument = z.strictObject({
  /**
   * true ONLY for the development fixture shipped in tests/fixtures. The
   * loader refuses to treat fixture rows as production data.
   */
  isDevelopmentFixture: z.boolean(),
  /** Number of rows that the complete production catalog will contain. */
  expectedRowCount: z.number().int().positive(),
  rows: z.array(CatalogRow),
  createdAt: IsoDate,
});
export type CatalogDocument = z.infer<typeof CatalogDocument>;

/** Error thrown when catalog data is missing, invalid, or mislabeled. */
export class CatalogError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CatalogError';
  }
}

/**
 * Load and validate a catalog document from disk.
 * @param path path to catalog-139.json.
 * @param options.allowDevelopmentFixture when false (the default), fixture
 * catalogs throw instead of loading, so production paths cannot silently run
 * on placeholder rows.
 */
export function loadCatalog(
  path: string,
  options: { allowDevelopmentFixture?: boolean } = {},
): CatalogDocument {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (cause) {
    throw new CatalogError(
      `catalog at ${path} is unavailable: ${(cause as Error).message}. ` +
        'The production 139-row catalog is delivered by a separate ticket; ' +
        'tests use tests/fixtures/catalog-dev-fixture.json explicitly.',
    );
  }
  const doc = CatalogDocument.parse(raw);
  if (doc.isDevelopmentFixture && options.allowDevelopmentFixture !== true) {
    throw new CatalogError(
      `catalog at ${path} is a labeled development fixture; pass ` +
        `{ allowDevelopmentFixture: true } to use it intentionally`,
    );
  }
  if (!doc.isDevelopmentFixture && doc.rows.length !== doc.expectedRowCount) {
    throw new CatalogError(
      `production catalog at ${path} declares ${doc.expectedRowCount} rows but contains ${doc.rows.length}`,
    );
  }
  return doc;
}
