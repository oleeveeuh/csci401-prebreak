/** Standalone engine intake from Aaron's September 23 Deliverable 3 package. */
import { z } from 'zod';
import { ResolvedSiteContext } from './project-input.js';

// Validate without trimming or coercion: supplied identifiers and text survive intact.
const Nonblank = z.string().refine((value) => value.trim().length > 0, 'must not be blank');
const RequestId = Nonblank.max(128);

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
    path: Nonblank.refine(
      (value) =>
        !/[\\:]/.test(value) &&
        Array.from(value).every((character) => character.charCodeAt(0) >= 32) &&
        value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..'),
      'must be a relative input-bundle path using /, without drive letters or traversal segments',
    ),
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
    // The sponsor supplied only []. Preserve all JSON; do not pretend to validate
    // findings, promote them to evidence, or mark their fields completed.
    existingFindings: z.array(z.json()),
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

/** PB-005 handoff: implement this membership lookup in the complete catalog loader. */
export interface RequestedFieldLookup {
  readonly catalogId: string;
  readonly catalogVersion: number;
  readonly fieldIds: ReadonlySet<string>;
}

/** Validate shape AND catalog membership. ResearchRequest.parse alone checks shape. */
export function parseResearchRequest(
  input: unknown,
  catalog: RequestedFieldLookup,
): ResearchRequest {
  return ResearchRequest.superRefine((request, ctx) => {
    request.requestedFieldIds.forEach((id, index) => {
      if (!catalog.fieldIds.has(id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['requestedFieldIds', index],
          message: `unknown field ID in ${catalog.catalogId}: ${id}`,
        });
      }
    });
  }).parse(input);
}

/**
 * Temporary membership bridge for the supplied catalog. Checks IDs/count only;
 * PB-005 owns the complete catalog schema, value kinds, indexes and routing.
 * Accept parsed JSON so intake never needs to locate a sponsor's local files.
 */
export function createRequestedFieldLookup(input: unknown): RequestedFieldLookup {
  const catalog = z
    .object({
      version: z.literal(1),
      id: Nonblank,
      fieldCount: z.number().int().positive(),
      fields: z.array(z.object({ id: Nonblank })).min(1),
    })
    .superRefine((value, ctx) => {
      if (value.fieldCount !== value.fields.length) {
        ctx.addIssue({
          code: 'custom',
          path: ['fieldCount'],
          message: 'declared count must match fields.length',
        });
      }
      const ids = new Set<string>();
      value.fields.forEach((field, index) => {
        if (ids.has(field.id)) {
          ctx.addIssue({
            code: 'custom',
            path: ['fields', index, 'id'],
            message: `duplicate catalog ID: ${field.id}`,
          });
        }
        ids.add(field.id);
      });
    })
    .parse(input);
  return {
    catalogId: catalog.id,
    catalogVersion: catalog.version,
    fieldIds: new Set(catalog.fields.map((field) => field.id)),
  };
}
