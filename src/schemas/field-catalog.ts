/**
 * The sponsor's site-dossier field catalog: the fields Prebreak understands,
 * each with the value kind a finding for it must carry. The catalog is loaded
 * from the sponsor contract package and parsed at module load, so a missing
 * or malformed catalog fails before any run starts.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { Id } from './project-input.js';

/** Sponsor contract package. Resolved from this module so the cwd never matters. */
export const SPONSOR_CONTRACT_DIR = fileURLToPath(
  new URL('../../examples/sponsor/', import.meta.url),
);

/** Absolute path to a file in the sponsor contract package. */
export function sponsorContractPath(fileName: string): string {
  return join(SPONSOR_CONTRACT_DIR, fileName);
}

export const FIELD_CATALOG_PATH = sponsorContractPath('site-dossier-catalog.v1.json');

// Declared in TS so they are literal unions; the catalog's own arrays must
// match them exactly or loading fails.
export const VALUE_KINDS = [
  'text',
  'number',
  'boolean',
  'date',
  'list',
  'range',
  'location',
] as const;
export const ValueKind = z.enum(VALUE_KINDS);
export type ValueKind = z.infer<typeof ValueKind>;

export const FINDING_STATUSES = [
  'evidenced',
  'derived',
  'conflicting',
  'not-found',
  'unavailable',
  'not-applicable',
  'requires-document',
] as const;
export const FindingStatus = z.enum(FINDING_STATUSES);
export type FindingStatus = z.infer<typeof FindingStatus>;

/** Issuing level of government, not a measure of source reliability. */
export const AUTHORITY_LEVELS = [
  'private-recorded',
  'special-district',
  'municipal',
  'county',
  'regional',
  'tribal',
  'state',
  'federal',
] as const;
export const AuthorityLevel = z.enum(AUTHORITY_LEVELS);
export type AuthorityLevel = z.infer<typeof AuthorityLevel>;

// Every level is .readonly(), which freezes the parsed value, so the loaded
// catalog can't be changed by accident at compile time or at runtime.
export const CatalogField = z
  .strictObject({
    id: Id,
    domain: Id,
    label: z.string().trim().min(1),
    valueKind: ValueKind,
  })
  .readonly();
export type CatalogField = z.infer<typeof CatalogField>;

function sameMembers(actual: readonly string[], expected: readonly string[]): boolean {
  return (
    actual.length === expected.length &&
    new Set(actual).size === actual.length &&
    expected.every((item) => actual.includes(item))
  );
}

export const FieldCatalog = z
  .strictObject({
    version: z.number().int().positive(),
    id: Id,
    fieldCount: z.number().int().positive(),
    requiredOnCanonicalDossier: z.boolean(),
    valueKinds: z.array(z.string()).readonly(),
    findingStatuses: z.array(z.string()).readonly(),
    authorityLevels: z.array(z.string()).readonly(),
    fields: z.array(CatalogField).min(1).readonly(),
  })
  .superRefine((catalog, ctx) => {
    const declared = [
      ['valueKinds', catalog.valueKinds, VALUE_KINDS],
      ['findingStatuses', catalog.findingStatuses, FINDING_STATUSES],
      ['authorityLevels', catalog.authorityLevels, AUTHORITY_LEVELS],
    ] as const;
    for (const [key, actual, expected] of declared) {
      if (!sameMembers(actual, expected)) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: `${key} drifted from the TS declaration: [${actual.join(', ')}]`,
        });
      }
    }
    if (catalog.fieldCount !== catalog.fields.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['fieldCount'],
        message: `declares ${catalog.fieldCount} fields but contains ${catalog.fields.length}`,
      });
    }
    const seen = new Set<string>();
    catalog.fields.forEach((field, index) => {
      if (seen.has(field.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['fields', index, 'id'],
          message: `duplicate field ID: ${field.id}`,
        });
      }
      seen.add(field.id);
      if (!field.id.startsWith(`${field.domain}.`) || field.id.length <= field.domain.length + 1) {
        ctx.addIssue({
          code: 'custom',
          path: ['fields', index, 'id'],
          message: `field ID ${field.id} is not <domain>.<name> for domain ${field.domain}`,
        });
      }
      if (!catalog.valueKinds.includes(field.valueKind)) {
        ctx.addIssue({
          code: 'custom',
          path: ['fields', index, 'valueKind'],
          message: `value kind ${field.valueKind} is not declared in valueKinds`,
        });
      }
    });
  })
  .readonly();
export type FieldCatalog = z.infer<typeof FieldCatalog>;

/** Read and validate a catalog file. */
export function loadFieldCatalog(path: string): FieldCatalog {
  return FieldCatalog.parse(JSON.parse(readFileSync(path, 'utf8')));
}

export const fieldCatalog: FieldCatalog = loadFieldCatalog(FIELD_CATALOG_PATH);

const fieldsById: ReadonlyMap<string, CatalogField> = new Map(
  fieldCatalog.fields.map((field) => [field.id, field]),
);

export function getField(fieldId: string): CatalogField | undefined {
  return fieldsById.get(fieldId);
}

export function isKnownFieldId(fieldId: string): boolean {
  return fieldsById.has(fieldId);
}

/** Identifies which catalog a run was validated against. */
export const catalogMetadata: Readonly<{ id: string; version: number; fieldCount: number }> =
  Object.freeze({
    id: fieldCatalog.id,
    version: fieldCatalog.version,
    fieldCount: fieldCatalog.fieldCount,
  });

// Object.freeze doesn't stop Set.add, so the exported set rejects writes itself.
class FrozenSet<T> extends Set<T> {
  constructor(items: Iterable<T>) {
    super();
    for (const item of items) super.add(item);
    Object.freeze(this);
  }
  override add(): this {
    throw new TypeError('catalog field IDs are read-only');
  }
  override delete(): boolean {
    throw new TypeError('catalog field IDs are read-only');
  }
  override clear(): void {
    throw new TypeError('catalog field IDs are read-only');
  }
}

/**
 * The intake boundary the research request is validated against: which
 * catalog a request was checked against and which field IDs it may request.
 * Declared here so this module owns the contract; research-request re-exports
 * the type so the documented public import path keeps working.
 */
export interface RequestedFieldLookup {
  readonly catalogId: string;
  readonly catalogVersion: number;
  readonly fieldIds: ReadonlySet<string>;
}

export function createRequestedFieldLookup(input: unknown): RequestedFieldLookup {
  // Custom files must pass the same full validation as the bundled catalog.
  // Never construct an authoritative lookup from only an unchecked ID list.
  const catalog = FieldCatalog.parse(input);
  return Object.freeze({
    catalogId: catalog.id,
    catalogVersion: catalog.version,
    fieldIds: new FrozenSet(catalog.fields.map((field) => field.id)),
  });
}

export const requestedFieldLookup = createRequestedFieldLookup(fieldCatalog);
