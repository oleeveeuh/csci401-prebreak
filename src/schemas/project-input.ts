/**
 * Project-facing input contracts: the customer-supplied facts that seed a
 * Prebreak research run, the resolved internal site context derived from them,
 * and the upload manifest describing customer-provided files.
 *
 * These are application-owned schemas. They never import from the harness.
 */
import { z } from 'zod';

/** A parsed, validated calendar date (YYYY-MM-DD) or timestamp in ISO form. */
export const IsoDate = z
  .string()
  .regex(
    /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/,
    'must be an ISO-8601 date or timestamp',
  );
export type IsoDate = z.infer<typeof IsoDate>;

/** Identifiers are opaque, non-empty strings with no leading/trailing space. */
export const Id = z.string().trim().min(1).max(128);
export type Id = z.infer<typeof Id>;

/** Jurisdictions are recorded as free-form but normalized strings (e.g. "US-CA", "US"). */
export const Jurisdiction = z.string().trim().min(1).max(128);
export type Jurisdiction = z.infer<typeof Jurisdiction>;

/**
 * The customer's raw project request. This is the only schema in a run whose
 * values come directly from the customer without research behind them.
 */
export const ProjectInput = z.strictObject({
  /** Stable project identifier chosen by the caller. */
  projectId: Id,
  /** Human-readable project name. */
  name: z.string().trim().min(1).max(256),
  /** Street address of the site, as supplied by the customer. */
  siteAddress: z.string().trim().min(1).max(512),
  /** Optional secondary address detail (unit, parcel, cross-street). */
  siteAddressDetail: z.string().trim().max(512).optional(),
  /** City name. */
  city: z.string().trim().min(1).max(128),
  /** State or province code (e.g. "CA"). */
  stateOrProvince: z.string().trim().min(1).max(64),
  /** Postal code as text (leading zeros preserved). */
  postalCode: z.string().trim().min(1).max(32),
  /** Country code (ISO 3166-1 alpha-2 preferred). */
  countryCode: z.string().trim().length(2).toUpperCase(),
  /** Assessor's parcel number or equivalent local identifier, when known. */
  parcelNumber: z.string().trim().max(128).optional(),
  /** The development program the customer intends (e.g. "12-unit multifamily"). */
  intendedProgram: z.string().trim().min(1).max(1024),
  /** Any customer-stated constraints that scope the research. */
  customerConstraints: z.array(z.string().trim().min(1)).default([]),
  /** Date the customer supplied this input. */
  suppliedOn: IsoDate,
  /** Free-form customer notes. */
  notes: z.string().trim().max(8192).optional(),
});
export type ProjectInput = z.infer<typeof ProjectInput>;

/**
 * The internal, normalized site context resolved from a ProjectInput before
 * research begins (geocoding, jurisdiction assignment, parcel resolution).
 * Populated by the (future) site-context service; a run must not proceed to
 * research until this is present and valid in the workspace.
 */
export const ResolvedSiteContext = z.strictObject({
  projectId: Id,
  /** Normalized jurisdiction chain, most specific first (e.g. city, county, state, country). */
  jurisdictionChain: z.array(Jurisdiction).min(1),
  /** Resolved parcel identifiers by authority. */
  parcels: z.array(
    z.strictObject({
      authority: z.string().trim().min(1).max(128),
      parcelId: z.string().trim().min(1).max(128),
    }),
  ),
  /** Latitude/longitude in decimal degrees when resolved. */
  coordinates: z
    .strictObject({
      latitude: z.number().min(-90).max(90),
      longitude: z.number().min(-180).max(180),
    })
    .optional(),
  /** When this context was resolved. */
  resolvedAt: IsoDate,
});
export type ResolvedSiteContext = z.infer<typeof ResolvedSiteContext>;

/** One customer-provided file registered for a run. */
export const UploadManifestEntry = z.strictObject({
  /** Stable entry id within the manifest. */
  entryId: Id,
  /** Original file name as supplied by the customer. */
  originalFileName: z.string().trim().min(1).max(256),
  /** Workspace-relative path of the preserved original under uploads/originals/. */
  preservedPath: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .regex(/^[^/].*/, 'must be a workspace-relative path without a leading separator')
    .refine((p) => !p.includes('..'), 'must not contain path traversal segments'),
  /** Byte size of the preserved original. */
  sizeBytes: z.number().int().nonnegative(),
  /** Best-effort MIME type. */
  mimeType: z.string().trim().min(1).max(128),
  /** SHA-256 of the preserved original, hex-encoded. */
  sha256: z.string().regex(/^[0-9a-f]{64}$/, 'must be a lowercase hex sha256'),
  /** Optional customer-provided description of the document. */
  description: z.string().trim().max(1024).optional(),
});
export type UploadManifestEntry = z.infer<typeof UploadManifestEntry>;

/** The manifest of all customer uploads preserved for a run. */
export const UploadManifest = z.strictObject({
  projectId: Id,
  entries: z.array(UploadManifestEntry),
  createdAt: IsoDate,
});
export type UploadManifest = z.infer<typeof UploadManifest>;
