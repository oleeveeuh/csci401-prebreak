/**
 * ScoutFindings: the structured result a Case Scout returns for one
 * discovery assignment. A scout proposes source candidates; they are
 * working records under research/ — never canonical evidence. Adoption into
 * a Specialist's Research Packet (and from there into the evidence ledger)
 * is a later, reviewed step.
 *
 * Application-owned schema. It never imports from the harness.
 */
import { z } from 'zod';
import { Id, IsoDate, Jurisdiction } from './project-input.js';
import { AuthorityClassification } from './evidence.js';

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
});
export type ScoutFindings = z.infer<typeof ScoutFindings>;

/**
 * Cross-field validation: candidates must be unique, and a findings record
 * with neither candidates nor open questions did no discoverable work.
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
  if (candidate.sourceCandidates.length === 0 && candidate.openQuestions.length === 0) {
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
