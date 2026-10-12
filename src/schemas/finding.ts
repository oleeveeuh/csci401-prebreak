/**
 * Finding: the engine's answer for one catalog field, in the sponsor's output
 * format. The shape depends on the finding status, so a finding is a
 * discriminated union on `status` rather than one object with optional
 * fields; that is what stops a `conflicting` finding from carrying a single
 * chosen value.
 */
import { z } from 'zod';
import { Id, IsoDate } from './project-input.js';

// Only `text` appears in the sponsor's output example. Q2 is our open
// question to the sponsor: what shape does a value of each other kind take?
export const FindingValue = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('text'), value: z.string().min(1) }),
  // PROVISIONAL(Q2, non-text value shape): unknown whether numbers carry units.
  z.strictObject({ kind: z.literal('number'), value: z.number() }),
  // PROVISIONAL(Q2, non-text value shape): guessed.
  z.strictObject({ kind: z.literal('boolean'), value: z.boolean() }),
  // PROVISIONAL(Q2, non-text value shape): guessed as an ISO date string.
  z.strictObject({ kind: z.literal('date'), value: IsoDate }),
  // PROVISIONAL(Q2, non-text value shape): item type unknown; strings for now.
  z.strictObject({ kind: z.literal('list'), value: z.array(z.string().min(1)) }),
  // PROVISIONAL(Q2, non-text value shape): guessed.
  z.strictObject({
    kind: z.literal('range'),
    value: z
      .strictObject({ min: z.number(), max: z.number() })
      .refine((range) => range.min <= range.max, { message: 'range min exceeds max' }),
  }),
  // PROVISIONAL(Q2, non-text value shape): mirrors the input's coordinates.
  z.strictObject({
    kind: z.literal('location'),
    value: z.strictObject({
      lat: z.number().min(-90).max(90),
      lon: z.number().min(-180).max(180),
    }),
  }),
]);
export type FindingValue = z.infer<typeof FindingValue>;

/** One competing value in a `conflicting` finding, with the sources that support it. */
export const Candidate = z.strictObject({
  value: FindingValue,
  sourceIds: z.array(Id).min(1),
});
export type Candidate = z.infer<typeof Candidate>;

// The four arrays are always present in the sponsor's format, even when empty.
const findingBase = {
  fieldId: Id,
  sourceIds: z.array(Id),
  inputFactIds: z.array(Id),
  candidates: z.array(Candidate),
  documentTypes: z.array(z.string().trim().min(1)),
};

const Prose = z.string().trim().min(1);
const Note = Prose.optional();

export const EvidencedFinding = z.strictObject({
  ...findingBase,
  status: z.literal('evidenced'),
  value: FindingValue,
  sourceIds: z.array(Id).min(1),
});

/**
 * Team definition: a value computed from other findings in the same output.
 * `inputFactIds` are those findings' field IDs; `method` states the computation.
 */
export const DerivedFinding = z.strictObject({
  ...findingBase,
  status: z.literal('derived'),
  value: FindingValue,
  inputFactIds: z.array(Id).min(1),
  method: Prose,
});

/** Top-level `sourceIds` is the union of the candidates' sources. */
export const ConflictingFinding = z.strictObject({
  ...findingBase,
  status: z.literal('conflicting'),
  candidates: z.array(Candidate).min(2),
  note: Note,
});

/**
 * `sourceIds` lists where the engine searched. A not-found claim needs that
 * search context: at least one source searched or notes on the search.
 */
export const NotFoundFinding = z
  .strictObject({
    ...findingBase,
    status: z.literal('not-found'),
    searchNotes: Note,
  })
  .refine((finding) => finding.sourceIds.length > 0 || finding.searchNotes !== undefined, {
    message: 'a not-found finding needs a source searched or search notes',
    path: ['sourceIds'],
  });

/**
 * Team definition: the engine found a source that holds the answer but could
 * not read it (paywall, login, outage). Unlike not-found, which means the
 * sources searched came up empty, the answer exists and `sourceIds` names
 * where it is.
 */
export const UnavailableFinding = z.strictObject({
  ...findingBase,
  status: z.literal('unavailable'),
  sourceIds: z.array(Id).min(1),
  reason: Prose,
});

/**
 * Team definition: the field does not apply to this property. The reason must
 * rest on sources or on other findings in the same output (`inputFactIds`).
 */
export const NotApplicableFinding = z
  .strictObject({
    ...findingBase,
    status: z.literal('not-applicable'),
    reason: Prose,
  })
  .refine((finding) => finding.sourceIds.length > 0 || finding.inputFactIds.length > 0, {
    message: 'a not-applicable finding needs at least one source or input fact',
    path: ['sourceIds'],
  });

export const RequiresDocumentFinding = z.strictObject({
  ...findingBase,
  status: z.literal('requires-document'),
  documentTypes: z.array(z.string().trim().min(1)).min(1),
  reason: Prose,
});

export const Finding = z.discriminatedUnion('status', [
  EvidencedFinding,
  DerivedFinding,
  ConflictingFinding,
  NotFoundFinding,
  UnavailableFinding,
  NotApplicableFinding,
  RequiresDocumentFinding,
]);
export type Finding = z.infer<typeof Finding>;

/** Every value a finding asserts, including each conflicting candidate's. */
export function findingValues(finding: Finding): FindingValue[] {
  const values = finding.candidates.map((candidate) => candidate.value);
  if (finding.status === 'evidenced' || finding.status === 'derived') {
    values.unshift(finding.value);
  }
  return values;
}
