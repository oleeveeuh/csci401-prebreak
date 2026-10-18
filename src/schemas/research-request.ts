/** Standalone engine intake from Aaron's September 23 Deliverable 3 package. */
import { z } from 'zod';
import { ResolvedSiteContext } from './project-input.js';
import { requestedFieldLookup, type RequestedFieldLookup } from './field-catalog.js';
import { Finding } from './finding.js';

// Retain the public import path; PB-005 now owns full catalog validation.
export { createRequestedFieldLookup } from './field-catalog.js';
export type { RequestedFieldLookup } from './field-catalog.js';

// Validate without trimming or coercion: supplied identifiers and text survive intact.
export const Nonblank = z.string().refine((value) => value.trim().length > 0, 'must not be blank');
export const RequestId = Nonblank.max(128);

/**
 * One path-safety rule, shared by the request's document references and the
 * PB-009 manifest: relative to the caller's input bundle, / separators, no
 * drive letters, no traversal segments, no control characters, no
 * Windows-reserved device names, no trailing dots or spaces.
 */
// Windows maps a final component named CON, PRN, AUX, NUL, COM1-9, or LPT1-9
// to a device — case-insensitively, even with an extension, and matching on
// the stem before the first dot. Opening one can hang (a serial port) or read
// a device instead of a bundled document.
const WINDOWS_RESERVED_DEVICE = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9])$/i;

export const InputBundleRelativePath = Nonblank.refine(
  (value) =>
    !/[\\:]/.test(value) &&
    Array.from(value).every((character) => character.charCodeAt(0) >= 32) &&
    value.split('/').every(
      (segment) =>
        segment !== '' &&
        segment !== '.' &&
        segment !== '..' &&
        // Win32 strips trailing dots and spaces from every component, so a
        // stored name would silently read back as a different file.
        !segment.endsWith('.') &&
        !segment.endsWith(' ') &&
        !WINDOWS_RESERVED_DEVICE.test(segment.split('.')[0] ?? ''),
    ),
  'must be a relative input-bundle path using /, without drive letters, traversal segments, Windows-reserved names, or trailing dots and spaces',
);

export const ResearchSubject = z
  .object({
    apn: Nonblank.nullable().optional(),
    address: Nonblank.nullable().optional(),
    jurisdiction: Nonblank.nullable().optional(),
    county: Nonblank.nullable().optional(),
    state: Nonblank.nullable().optional(),
    coordinates: z
      .strictObject({ lat: z.number().min(-90).max(90), lon: z.number().min(-180).max(180) })
      .nullable()
      .optional(),
  })
  .catchall(z.json())
  .refine((subject) => subject.apn || subject.address || subject.coordinates, {
    message: 'supply at least one property locator: apn, address, or coordinates',
  });

/** A reference in the caller's input bundle, NOT a file read or preserved upload. */
export const ResearchDocumentReference = z
  .object({
    id: RequestId,
    name: Nonblank,
    path: InputBundleRelativePath,
  })
  .catchall(z.json());

export const ResearchRequest = z
  .object({
    version: z.literal(1),
    taskId: RequestId,
    objective: Nonblank,
    subject: ResearchSubject,
    projectContext: z
      .object({ developmentIntent: Nonblank.optional(), notes: z.array(z.string()).optional() })
      .catchall(z.json()),
    requestedFieldIds: z.array(Nonblank).min(1),
    // Validated against PB-004's Finding schema — the sponsor's own output
    // format and official status vocabulary. Findings are preserved exactly
    // as supplied: never promoted to evidence, never marked completed.
    existingFindings: z.array(Finding),
    documents: z.array(ResearchDocumentReference),
  })
  .catchall(z.json())
  .superRefine((request, ctx) => {
    const fields = new Set<string>();
    request.requestedFieldIds.forEach((id, index) => {
      if (fields.has(id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['requestedFieldIds', index],
          message: `duplicate field ID: ${id}`,
        });
      }
      fields.add(id);
    });
    const documents = new Set<string>();
    request.documents.forEach((document, index) => {
      if (documents.has(document.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['documents', index, 'id'],
          message: `duplicate document ID: ${document.id}`,
        });
      }
      documents.add(document.id);
    });
  });
export type ResearchRequest = z.infer<typeof ResearchRequest>;

/** Same unresolved facts as the legacy brief, keyed by engine task identity. */
export const ResearchResolvedSiteContext = ResolvedSiteContext.omit({ projectId: true }).extend({
  taskId: RequestId,
});

/** The request schema plus the catalog-membership rule; shared by both APIs below. */
const requestWithCatalog = (catalog: RequestedFieldLookup) =>
  ResearchRequest.superRefine((request, ctx) => {
    request.requestedFieldIds.forEach((id, index) => {
      if (!catalog.fieldIds.has(id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['requestedFieldIds', index],
          message: `unknown field ID in ${catalog.catalogId}: ${id}`,
        });
      }
    });
  });

/**
 * The structured error shape shared by intake-style results (request
 * validation, the PB-009 manifest, the PB-010 workspace initializer): every
 * issue keeps its field path so callers can pinpoint the rejection.
 */
export type StructuredIssue = {
  path: ReadonlyArray<string | number>;
  message: string;
};

/** Map Zod issues to structured errors without throwing. */
export function zodIssuesToErrors(error: z.ZodError): ReadonlyArray<StructuredIssue> {
  return error.issues.map((issue) => ({
    path: issue.path.map((segment) => (typeof segment === 'symbol' ? String(segment) : segment)),
    message: issue.message,
  }));
}

/**
 * Structured intake result for callers that do not want exceptions: either
 * the validated request, or every validation issue with its field path.
 */
export type ResearchRequestValidation =
  { ok: true; request: ResearchRequest } | { ok: false; errors: ReadonlyArray<StructuredIssue> };

/** Validate a request and RETURN structured errors instead of throwing. */
export function validateResearchRequest(
  input: unknown,
  catalog: RequestedFieldLookup = requestedFieldLookup,
): ResearchRequestValidation {
  const result = requestWithCatalog(catalog).safeParse(input);
  if (!result.success) {
    return { ok: false, errors: zodIssuesToErrors(result.error) };
  }
  return { ok: true, request: result.data };
}

/** Validate shape AND catalog membership. ResearchRequest.parse alone checks shape. */
export function parseResearchRequest(
  input: unknown,
  catalog: RequestedFieldLookup = requestedFieldLookup,
): ResearchRequest {
  return requestWithCatalog(catalog).parse(input);
}
