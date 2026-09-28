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
 * Customer-supplied research inputs from the sponsor's capstone specification
 * (Inputs / Project brief). County + APN form one conceptual parcel locator.
 * Application metadata and resolved site facts are separate contracts below.
 * These local field names are not yet the sponsor's @prebreak/schemas wire format.
 */
export const ProjectBrief = z.strictObject({
  county: z.string().trim().min(1).max(128),
  /** APNs are text: retain leading zeros, separators, and county-specific formats. */
  parcelNumber: z.string().trim().min(1).max(128),
  /** Proposed homes, not an inferred zoning capacity or plan-tested yield. */
  targetUnits: z.number().int().positive(),
  /** The sponsor's examples are not a closed list of permitted project types. */
  projectType: z.string().trim().min(1).max(128),
  description: z.string().trim().min(1).max(8192),
  /** Customer-provided address, when known; not a resolved situs address. */
  siteAddress: z.string().trim().min(1).max(512).optional(),
  tenure: z.enum(['rental', 'for-sale']).optional(),
  affordability: z
    .strictObject({
      affordableUnitsPercent: z.number().min(0).max(100),
      /** Preserve the stated AMI band; do not infer a legal income category. */
      amiBand: z.string().trim().min(1).max(128),
    })
    .optional(),
  claimedApprovalPath: z.string().trim().min(1).max(2048).optional(),
  /** Applicant-stated acres; never substituted for independently measured acreage. */
  knownAcreage: z.number().positive().optional(),
});
export type ProjectBrief = z.infer<typeof ProjectBrief>;

/**
 * Workspace input: a validated customer brief plus application metadata.
 * The caller supplies projectId for workspace identity; customers do not need
 * to provide a project name, internal ID, timestamp, or run settings as research.
 */
export const ProjectInput = ProjectBrief.extend({
  projectId: Id,
  name: z.string().trim().min(1).max(256).optional(),
  suppliedOn: IsoDate.optional(),
});
export type ProjectInput = z.infer<typeof ProjectInput>;

/**
 * Site facts supplied by Prebreak or a future resolver. Omitted facts normalize
 * to explicit nulls, meaning unresolved, rather than fabricated location data.
 * Null does not prove that an address, boundary, or jurisdiction does not exist.
 */
export const ResolvedSiteContext = z.strictObject({
  projectId: Id,
  /** Most specific first; may start at county level for unincorporated land. */
  jurisdictionChain: z.array(Jurisdiction).min(1).nullable().default(null),
  /** Resolved parcel identifiers by authority. */
  parcels: z
    .array(
      z.strictObject({
        authority: z.string().trim().min(1).max(128),
        parcelId: z.string().trim().min(1).max(128),
      }),
    )
    .min(1)
    .nullable()
    .default(null),
  situsAddress: z.string().trim().min(1).max(512).nullable().default(null),
  city: z.string().trim().min(1).max(128).nullable().default(null),
  stateOrProvince: z.string().trim().min(1).max(64).nullable().default(null),
  postalCode: z.string().trim().min(1).max(32).nullable().default(null),
  /** Latitude/longitude in decimal degrees when resolved. */
  coordinates: z
    .strictObject({
      latitude: z.number().min(-90).max(90),
      longitude: z.number().min(-180).max(180),
    })
    .nullable()
    .default(null),
  /** Supplied JSON geometry retained verbatim; this schema does not validate topology. */
  parcelBoundary: z.record(z.string(), z.json()).nullable().default(null),
  measuredAcreage: z.number().positive().nullable().default(null),
  permittingJurisdiction: z
    .strictObject({
      name: Jurisdiction,
      level: z.enum(['city', 'county', 'other']),
    })
    .nullable()
    .default(null),
  parcelDataSource: z
    .strictObject({
      name: z.string().trim().min(1).max(256),
      url: z.string().url().optional(),
    })
    .nullable()
    .default(null),
  /** Preserve the provider's confidence vocabulary instead of inventing a score. */
  matchConfidence: z.string().trim().min(1).max(256).nullable().default(null),
  matchCaveat: z.string().trim().min(1).max(2048).nullable().default(null),
  /** Null until a resolver has supplied a resolution timestamp. */
  resolvedAt: IsoDate.nullable().default(null),
});
export type ResolvedSiteContext = z.infer<typeof ResolvedSiteContext>;
/** Allows callers to omit unresolved fields; parsing expands them to null. */
export type ResolvedSiteContextInput = z.input<typeof ResolvedSiteContext>;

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
