/**
 * Finding: the engine's answer for one catalog field, in the sponsor's output
 * format. The shape depends on the finding status, so a finding is a
 * discriminated union on `status` rather than one object with optional
 * fields; that is what stops a `conflicting` finding from carrying a single
 * chosen value.
 */
import { z } from 'zod';
import { Id, IsoDate } from './project-input.js';

// Only `text` appears in the sponsor's output example.
export const FindingValue = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('text'), value: z.string().min(1) }),
  // PROVISIONAL(Q2): unknown whether numbers carry units.
  z.strictObject({ kind: z.literal('number'), value: z.number() }),
  // PROVISIONAL(Q2): guessed shape.
  z.strictObject({ kind: z.literal('boolean'), value: z.boolean() }),
  // PROVISIONAL(Q2): guessed as an ISO date string.
  z.strictObject({ kind: z.literal('date'), value: IsoDate }),
  // PROVISIONAL(Q2): item type unknown; strings until the sponsor says otherwise.
  z.strictObject({ kind: z.literal('list'), value: z.array(z.string().min(1)) }),
  // PROVISIONAL(Q2): guessed shape.
  z.strictObject({
    kind: z.literal('range'),
    value: z
      .strictObject({ min: z.number(), max: z.number() })
      .refine((range) => range.min <= range.max, { message: 'range min exceeds max' }),
  }),
  // PROVISIONAL(Q2): mirrors the input's property coordinates.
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

const Note = z.string().trim().min(1).optional();

export const EvidencedFinding = z.strictObject({
  ...findingBase,
  status: z.literal('evidenced'),
  value: FindingValue,
  sourceIds: z.array(Id).min(1),
});

// PROVISIONAL(Q1): not in the output example; guessed as a value backed by
// input facts and/or sources.
export const DerivedFinding = z
  .strictObject({
    ...findingBase,
    status: z.literal('derived'),
    value: FindingValue,
  })
  .refine((finding) => finding.inputFactIds.length > 0 || finding.sourceIds.length > 0, {
    message: 'a derived finding needs at least one input fact or source',
    path: ['inputFactIds'],
  });

/** Top-level `sourceIds` is the union of the candidates' sources. */
export const ConflictingFinding = z.strictObject({
  ...findingBase,
  status: z.literal('conflicting'),
  candidates: z.array(Candidate).min(2),
  note: Note,
});

/** `sourceIds` lists where the engine searched. */
export const NotFoundFinding = z.strictObject({
  ...findingBase,
  status: z.literal('not-found'),
  searchNotes: Note,
});

// PROVISIONAL(Q1): not in the output example; guessed to mirror not-found.
export const UnavailableFinding = z.strictObject({
  ...findingBase,
  status: z.literal('unavailable'),
  searchNotes: Note,
});

// PROVISIONAL(Q1): not in the output example; guessed to carry a reason.
export const NotApplicableFinding = z.strictObject({
  ...findingBase,
  status: z.literal('not-applicable'),
  reason: Note,
});

export const RequiresDocumentFinding = z.strictObject({
  ...findingBase,
  status: z.literal('requires-document'),
  documentTypes: z.array(z.string().trim().min(1)).min(1),
  reason: Note,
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
