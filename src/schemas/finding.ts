/**
 * Finding: the engine's answer for one catalog field, in the sponsor's output
 * format. The shape depends on the finding status, so a finding is a
 * discriminated union on `status` rather than one object with optional
 * fields; that is what stops a `conflicting` finding from carrying a single
 * chosen value.
 */
import { z } from 'zod';
import { Id, IsoDate } from './project-input.js';

/**
 * Final value encoding (ADR: docs/adr/0001-output-contract.md). Only `text`
 * appears in the sponsor's output example, so the wrapper shape
 * `{ kind, value }` is sponsor-given and every non-text inner shape is a
 * team decision recorded in the ADR: numbers are unitless finite JSON
 * numbers (units stay in the evidence store's `normalizedValue`), `date` is
 * a `YYYY-MM-DD` calendar date, `list` is an array of nonblank strings in
 * caller order, `range` is `{ min, max }` with `min <= max`, and `location`
 * mirrors the request's `coordinates` exactly. Text is preserved verbatim —
 * never trimmed, folded, or reformatted — because findings quote sources.
 */
const VerbatimNonblank = z
  .string()
  .min(1)
  .refine((value) => value.trim().length > 0, { message: 'text must not be blank' });
const isFiniteNumber = (value: number) => Number.isFinite(value);
// Date.parse normalizes impossible dates ('2021-02-30' parses as March 2), so
// the calendar check round-trips the UTC components instead. The anchor year
// sidesteps Date.UTC mapping years 0-99 to 1900+year, and setUTCFullYear
// writes the two-digit years back exactly.
const isRealCalendarDate = (value: string) => {
  const [year, month, day] = value.split('-').map((part) => Number(part));
  const utc = new Date(Date.UTC(2000, (month ?? 1) - 1, day ?? 1));
  utc.setUTCFullYear(year!);
  return (
    utc.getUTCFullYear() === year &&
    utc.getUTCMonth() === (month ?? 1) - 1 &&
    utc.getUTCDate() === day
  );
};
const CalendarDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be a YYYY-MM-DD calendar date')
  .refine(isRealCalendarDate, { message: 'must be a real calendar date' });

export const FindingValue = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('text'), value: VerbatimNonblank }),
  z.strictObject({
    kind: z.literal('number'),
    value: z.number().refine(isFiniteNumber, { message: 'number value must be finite' }),
  }),
  z.strictObject({ kind: z.literal('boolean'), value: z.boolean() }),
  z.strictObject({ kind: z.literal('date'), value: CalendarDate }),
  z.strictObject({ kind: z.literal('list'), value: z.array(VerbatimNonblank) }),
  z.strictObject({
    kind: z.literal('range'),
    value: z
      .strictObject({
        min: z.number().refine(isFiniteNumber, { message: 'range bounds must be finite' }),
        max: z.number().refine(isFiniteNumber, { message: 'range bounds must be finite' }),
      })
      .refine((range) => range.min <= range.max, { message: 'range min exceeds max' }),
  }),
  z.strictObject({
    kind: z.literal('location'),
    value: z.strictObject({
      lat: z.number().min(-90).max(90),
      lon: z.number().min(-180).max(180),
    }),
  }),
]);
export type FindingValue = z.infer<typeof FindingValue>;

/**
 * The provisional encodings PB-004 shipped while sponsor question Q2 was
 * open: `date` accepted any ISO date or timestamp, numbers were not required
 * to be finite, and blank-looking text passed. Existing `research-result-1`
 * snapshots are validated against these shapes by the legacy reader so prior
 * exports stay readable; nothing new may be written with them (ADR:
 * docs/adr/0001-output-contract.md).
 */
export const LegacyFindingValue = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('text'), value: z.string().min(1) }),
  z.strictObject({ kind: z.literal('number'), value: z.number() }),
  z.strictObject({ kind: z.literal('boolean'), value: z.boolean() }),
  z.strictObject({ kind: z.literal('date'), value: IsoDate }),
  z.strictObject({ kind: z.literal('list'), value: z.array(z.string().min(1)) }),
  z.strictObject({
    kind: z.literal('range'),
    value: z
      .strictObject({ min: z.number(), max: z.number() })
      .refine((range) => range.min <= range.max, { message: 'range min exceeds max' }),
  }),
  z.strictObject({
    kind: z.literal('location'),
    value: z.strictObject({
      lat: z.number().min(-90).max(90),
      lon: z.number().min(-180).max(180),
    }),
  }),
]);
export type LegacyFindingValue = z.infer<typeof LegacyFindingValue>;

/**
 * One competing value in a `conflicting` finding, with the sources that
 * support it.
 */
const candidateWith = (Value: typeof FindingValue | typeof LegacyFindingValue) =>
  z.strictObject({
    value: Value,
    sourceIds: z.array(Id).min(1),
  });

export const Candidate = candidateWith(FindingValue);
export type Candidate = z.infer<typeof Candidate>;

// The four arrays are always present in the sponsor's format, even when empty.
const Prose = z.string().trim().min(1);
const Note = Prose.optional();

/**
 * All seven finding statuses, parameterized by the value and candidate
 * schemas so the finalized and legacy readers share one definition instead
 * of carrying parallel models. The limitation statuses carry no value, so
 * only their candidate arrays differ between the two variants.
 */
const findingStatuses = (
  Value: typeof FindingValue | typeof LegacyFindingValue,
  CandidateSchema: typeof Candidate | ReturnType<typeof candidateWith>,
) => {
  const findingBase = {
    fieldId: Id,
    sourceIds: z.array(Id),
    inputFactIds: z.array(Id),
    candidates: z.array(CandidateSchema),
    documentTypes: z.array(z.string().trim().min(1)),
  };
  return {
    /** A source states the value directly. */
    Evidenced: z.strictObject({
      ...findingBase,
      status: z.literal('evidenced'),
      value: Value,
      sourceIds: z.array(Id).min(1),
    }),
    /**
     * Team definition: a value computed from other findings in the same
     * output. `inputFactIds` are those findings' field IDs; `method` states
     * the computation.
     */
    Derived: z.strictObject({
      ...findingBase,
      status: z.literal('derived'),
      value: Value,
      inputFactIds: z.array(Id).min(1),
      method: Prose,
    }),
    /** Top-level `sourceIds` is the union of the candidates' sources. */
    Conflicting: z.strictObject({
      ...findingBase,
      status: z.literal('conflicting'),
      candidates: z.array(CandidateSchema).min(2),
      note: Note,
    }),
    /**
     * `sourceIds` lists where the engine searched. A not-found claim needs
     * that search context: at least one source searched or notes on the
     * search.
     */
    NotFound: z
      .strictObject({
        ...findingBase,
        status: z.literal('not-found'),
        searchNotes: Note,
      })
      .refine((finding) => finding.sourceIds.length > 0 || finding.searchNotes !== undefined, {
        message: 'a not-found finding needs a source searched or search notes',
        path: ['sourceIds'],
      }),
    /**
     * Team definition: the engine found a source that holds the answer but
     * could not read it (paywall, login, outage). Unlike not-found, which
     * means the sources searched came up empty, the answer exists and
     * `sourceIds` names where it is.
     */
    Unavailable: z.strictObject({
      ...findingBase,
      status: z.literal('unavailable'),
      sourceIds: z.array(Id).min(1),
      reason: Prose,
    }),
    /**
     * Team definition: the field does not apply to this property. The reason
     * must rest on sources or on other findings in the same output
     * (`inputFactIds`).
     */
    NotApplicable: z
      .strictObject({
        ...findingBase,
        status: z.literal('not-applicable'),
        reason: Prose,
      })
      .refine((finding) => finding.sourceIds.length > 0 || finding.inputFactIds.length > 0, {
        message: 'a not-applicable finding needs at least one source or input fact',
        path: ['sourceIds'],
      }),
    RequiresDocument: z.strictObject({
      ...findingBase,
      status: z.literal('requires-document'),
      documentTypes: z.array(z.string().trim().min(1)).min(1),
      reason: Prose,
    }),
  };
};

const finalStatuses = findingStatuses(FindingValue, Candidate);

export const EvidencedFinding = finalStatuses.Evidenced;
export const DerivedFinding = finalStatuses.Derived;
export const ConflictingFinding = finalStatuses.Conflicting;
export const NotFoundFinding = finalStatuses.NotFound;
export const UnavailableFinding = finalStatuses.Unavailable;
export const NotApplicableFinding = finalStatuses.NotApplicable;
export const RequiresDocumentFinding = finalStatuses.RequiresDocument;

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

/** The union the legacy reader validates `research-result-1` output against. */
const legacyStatuses = findingStatuses(LegacyFindingValue, candidateWith(LegacyFindingValue));

export const LegacyFinding = z.discriminatedUnion('status', [
  legacyStatuses.Evidenced,
  legacyStatuses.Derived,
  legacyStatuses.Conflicting,
  legacyStatuses.NotFound,
  legacyStatuses.Unavailable,
  legacyStatuses.NotApplicable,
  legacyStatuses.RequiresDocument,
]);
export type LegacyFinding = z.infer<typeof LegacyFinding>;

/** Every value a finding asserts, including each conflicting candidate's. */
export function findingValues(
  finding: Finding | LegacyFinding,
): (FindingValue | LegacyFindingValue)[] {
  const values = finding.candidates.map((candidate) => candidate.value);
  if (finding.status === 'evidenced' || finding.status === 'derived') {
    values.unshift(finding.value);
  }
  return values;
}
