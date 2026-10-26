/**
 * ScoutFindings: the structured result a Case Scout returns for one
 * discovery assignment. A scout proposes source candidates; they are
 * working records under research/ — never canonical evidence. Adoption into
 * a Specialist's Research Packet (and from there into the evidence ledger)
 * is a later, reviewed step.
 *
 * PB-037 extends the record with the case-scout assignment binding: the
 * assignment hash the scout echoes, the field IDs it addressed, how the
 * assignment ended (`completion`), and the limitations and failures it met.
 * Every PB-037 field is optional or defaulted, so records written before
 * PB-037 still parse unchanged.
 *
 * Measured usage (tokens, tool calls, time, cost) is deliberately NOT part
 * of a findings record: the orchestration reports it on the run it measured
 * (the PB-035 rule), so stored identity never varies with the wall clock.
 *
 * Application-owned schema. It never imports from the harness.
 */
import { z } from 'zod';
import { Id, IsoDate, Jurisdiction } from './project-input.js';
import { AuthorityClassification } from './evidence.js';

/** Lowercase hex sha256, as the orchestration stamps assignment bindings. */
const Sha256Hex = z.string().regex(/^[a-f0-9]{64}$/, 'must be a lowercase hex sha256');

/**
 * How a scout reports its assignment ended (PB-037):
 * - `complete`: the question is addressed, with at least one source candidate.
 * - `unresolved`: the scout could not resolve the question and hands it back
 *   through open questions — never dressed up as an answer.
 * - `limited`: the scout stopped early (budget, denied tools, unreachable
 *   sources) and says so in limitations.
 */
export const ScoutCompletion = z.enum(['complete', 'unresolved', 'limited']);
export type ScoutCompletion = z.infer<typeof ScoutCompletion>;

/** One attempt that failed — a denied tool call, an unreachable source. Never raw arguments. */
export const ScoutFailure = z.strictObject({
  /** What the scout was trying to do, in its own words (no tool arguments). */
  attempted: z.string().trim().min(1).max(256),
  /** Why it failed, as the scout understood it. */
  reason: z.string().trim().min(1).max(1024),
});
export type ScoutFailure = z.infer<typeof ScoutFailure>;

/** One source a scout proposes for review. */
export const ScoutSourceCandidate = z.strictObject({
  candidateId: Id,
  /** Human-readable citation of the candidate source. */
  citation: z.string().trim().min(1).max(2048),
  /** Publisher or custodian, when known. */
  publisher: z.string().trim().min(1).max(256).optional(),
  /** URL when the source was found online. */
  url: z.string().url().optional(),
  /** The scout's classification of the authority behind the source. */
  authority: AuthorityClassification.optional(),
  /** Jurisdiction the source governs, when jurisdictional. */
  jurisdiction: Jurisdiction.optional(),
  /** Why this candidate bears on the discovery question. */
  relevance: z.string().trim().min(1).max(2048),
  /** When the scout retrieved or verified the reference. */
  retrievedOn: IsoDate.optional(),
});
export type ScoutSourceCandidate = z.infer<typeof ScoutSourceCandidate>;

/** The complete discovery result for one scout assignment. */
export const ScoutFindings = z.strictObject({
  recordVersion: z.literal(1),
  findingsId: Id,
  /** The task or question the scout was assigned. */
  taskId: Id,
  /** The discovery question, restated. */
  question: z.string().trim().min(1).max(4096),
  /** The concrete role that produced the findings (e.g. "zoning-scout"). */
  scoutedBy: z.string().trim().min(1).max(64),
  /** Source candidates proposed for Specialist review. */
  sourceCandidates: z.array(ScoutSourceCandidate).default([]),
  /** Questions the scout could not resolve and hands back to the Lead. */
  openQuestions: z
    .array(
      z.strictObject({
        questionId: Id,
        question: z.string().trim().min(1).max(2048),
        blocker: z.string().trim().min(1).max(2048),
      }),
    )
    .default([]),
  createdAt: IsoDate,
  /** PB-037: sha256 of the case-scout assignment this record answers, echoed from the task letter. */
  assignmentSha256: Sha256Hex.optional(),
  /** PB-037: assigned field IDs the answer bears on; the parent checks they are within the assignment. */
  fieldIds: z.array(Id).default([]),
  /**
   * PB-037: how the assignment ended. Defaults to `complete` only so records
   * written before PB-037 still parse; the default is a compatibility shim,
   * not a claim — a pre-PB-037 record never stated a completion, and
   * consumers must not treat the defaulted value as one. Every record
   * written through the PB-037 runner states it explicitly, and the
   * assignment checks reject a defaulted-style dishonest claim (a `complete`
   * without an eligible candidate).
   */
  completion: ScoutCompletion.default('complete'),
  /** PB-037: what limited or blocked the research, said out loud. */
  limitations: z.array(z.string().trim().min(1).max(1024)).default([]),
  /** PB-037: attempts that failed (denied tools, unreachable sources); never raw arguments. */
  failures: z.array(ScoutFailure).default([]),
});
export type ScoutFindings = z.infer<typeof ScoutFindings>;

/**
 * Cross-field validation: candidates and questions must each be unique, and
 * a findings record must show either discoverable work (candidates or open
 * questions) or an explicit wall (limitations or failures). The explicit-wall
 * alternative is PB-037's: a scout stopped by its budget or by denied tools
 * must be able to say so honestly instead of inventing a candidate. Records
 * with none of the four did no discoverable work and are rejected.
 */
export function validateScoutFindings(candidate: ScoutFindings): ScoutFindings {
  const candidateIds = new Set(candidate.sourceCandidates.map((c) => c.candidateId));
  if (candidateIds.size !== candidate.sourceCandidates.length) {
    throw new Error(`scout findings ${candidate.findingsId} repeat a candidate id`);
  }
  const questionIds = new Set(candidate.openQuestions.map((q) => q.questionId));
  if (questionIds.size !== candidate.openQuestions.length) {
    throw new Error(`scout findings ${candidate.findingsId} repeat a question id`);
  }
  if (
    candidate.sourceCandidates.length === 0 &&
    candidate.openQuestions.length === 0 &&
    candidate.limitations.length === 0 &&
    candidate.failures.length === 0
  ) {
    throw new Error(
      `scout findings ${candidate.findingsId} carry neither source candidates nor open questions`,
    );
  }
  return candidate;
}

/** Parse and validate scout findings from unknown JSON. */
export function parseScoutFindings(input: unknown): ScoutFindings {
  return validateScoutFindings(ScoutFindings.parse(input));
}
