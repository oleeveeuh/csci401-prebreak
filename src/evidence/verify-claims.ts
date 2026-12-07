/**
 * PB-038: deterministic research-claim verification.
 *
 * A proposed fact is not true because its schema is valid, its source has an
 * ID, its value appears somewhere in a document, its packet was stored, or
 * an agent called its work complete. This service is the separate
 * verification layer: it reads PB-021 proposals and the PB-020/PB-023
 * artifacts they cite, and returns one internal verdict per claim —
 * `verified`, `unsupported`, `contradicted`, or `unverifiable` (see
 * src/schemas/verification.ts).
 *
 * Boundaries, by construction:
 *
 * - It never mutates what it verifies. `appendEvidence`, PB-019 exports, the
 *   manifest, and the extraction/OCR snapshots are only ever read. The only
 *   write is the record itself, published once under the repository's
 *   immutable, content-addressed artifact pattern.
 * - Retrieval is re-proven, never trusted: every document locator must
 *   resolve through the hash-bound PB-020/PB-023 readers against the saved
 *   manifest, the passage must be a verbatim quote of the stored text, and
 *   the value must sit inside the cited passage — not merely somewhere in
 *   the document.
 * - Support is not containment. Textual checks alone never verify; the
 *   question "does this passage support THIS catalog field" is posed to an
 *   injected, bounded support reviewer (the PB-023 engine pattern). Without
 *   a reviewer the service refuses to assert support: such claims come back
 *   `unverifiable`. No model provider is coupled to the core service, and
 *   the reviewer sees only the passage, the field metadata, and the proposed
 *   value — never tools, the filesystem, or the network.
 * - A lookup record saved and hash-checked before the run (a County or FEMA
 *   layer export) is confirmed through an injected saved-record reader
 *   (PB-058): the reader re-derives the field's value from the record and the
 *   claim verifies only when it matches. Without a reader those claims stay
 *   `unverifiable`. A value the request itself supplied is checked against
 *   the request and never verifies on that alone.
 * - A quotation that states no value for its field (its value is the whole
 *   passage and no typed value is mapped to it) is not a claim (PB-057): it
 *   is checked for source and wording,
 *   never sent for review, and does not set the field's verdict. A value
 *   computed in code is judged as a derivation: an injected re-deriver re-runs
 *   its rule from inputs confirmed in stored evidence. Without one it stays
 *   `unverifiable`.
 * - Source retrieval and authority validation for other sources outside the
 *   saved manifest (live agency queries, commercial lookups, scout-proposed
 *   URLs) belong to PB-039. Claims citing such sources are `unverifiable`
 *   here, with the source named in the record.
 * - Negative statuses (`not-found`, `unavailable`, `not-applicable`,
 *   `requires-document`) are never converted into verified absences. Their
 *   required support form is checked; the substantive claim itself stays
 *   unverifiable, because supplied records cannot prove a negative about the
 *   world.
 * - Conflicting candidates are verified independently and contradictions are
 *   preserved: one verified candidate never deletes, overwrites, or resolves
 *   another.
 *
 * Determinism: identities and record bytes exclude wall-clock duration, token
 * usage, and every other runtime measurement. `verifiedOn` is a required,
 * caller-supplied date (PB-024's rule), so repeated verification of unchanged
 * inputs reproduces the same `verificationId`, the same record bytes, and the
 * same artifact path instead of accumulating duplicates.
 */
import type { DocumentManifest, DocumentManifestEntry } from '../schemas/document-manifest.js';
import {
  documentRef,
  locatorKeyFor,
  normalizeQuoted,
  stableStringify,
  type AssignedDocument,
} from '../schemas/document-research.js';
import type { ProposedFact, ResolutionStatus, SourceRecord } from '../schemas/evidence.js';
import { getField, type CatalogField, type ValueKind } from '../schemas/field-catalog.js';
import type { ResearchPacket } from '../schemas/research-packet.js';
import type { ResearchRequest } from '../schemas/research-request.js';
import type { FindingValue } from '../schemas/finding.js';
import {
  makeDiagnosticEmitter,
  normalizeFailure,
  type DiagnosticRecorder,
} from '../orchestration/diagnostics.js';
import type { IsoDate } from '../schemas/project-input.js';
import {
  assessmentForSubject,
  claimVerificationId,
  parseClaimVerificationRecord,
  type ClaimVerdict,
  type ClaimVerificationCounts,
  type ClaimVerificationRecord,
  type CandidateVerification,
  type ClaimBasis,
  type ConflictVerification,
  type SubjectVerification,
  type SupportReviewerIdentity,
  type TypedValueMapping,
  type VerificationAssessment,
  type VerificationCheck,
  type VerificationMethod,
} from '../schemas/verification.js';
import { readEvidenceStoreFromContext, type EvidenceState } from './store.js';
import { carriesValue, containsNumber } from './value-match.js';
import {
  readDocumentExtractionsFromContext,
  type DocumentExtraction,
} from '../documents/extraction.js';
import { readDocumentOcrFromContext } from '../documents/ocr.js';
import {
  artifactHash,
  canonicalJson,
  publishArtifactOnce,
  readTaskContext,
} from '../orchestration/task-artifacts.js';

/** Where the record is published, content-addressed like every other artifact. */
export const CLAIM_VERIFICATION_DIR = 'verification';

/**
 * The semantic-support question, posed to an injected reviewer once every
 * deterministic check has passed. Bounded by shape: the reviewer receives
 * the field metadata, the cited passage, and the proposed value — never a
 * runtime, tools, or document bytes beyond the passage itself.
 */
export interface PassageSupportRequest {
  fieldId: string;
  fieldLabel: string;
  valueKind: ValueKind;
  /** The packet task's question, when a packet carries the field. */
  question: string | null;
  resolutionStatus: ResolutionStatus | null;
  /** The proposed fact's exact supporting passage. */
  passage: string;
  /** The proposed fact's exact value. */
  proposedValue: string;
  /**
   * The caller's typed value for this evidence, when one was supplied; it is
   * then the claim, read from `proposedValue`. Null means no typed form was
   * supplied and `proposedValue` itself is the claim: a quotation that claims
   * no value is never sent for review (PB-057).
   */
  typedValue: FindingValue | null;
}

/** What the reviewer concluded, always with a stated reason. */
export interface PassageSupportReview {
  outcome: 'supports' | 'contradicts' | 'insufficient';
  rationale: string;
}

/**
 * The injected semantic-support boundary (the PB-023 engine pattern). No
 * reviewer ships with this repository; tests and demonstrations provide
 * deterministic ones, and a future model-backed adapter implements the same
 * interface without touching this module.
 */
export interface PassageSupportReviewer {
  name: string;
  version: string;
  reviewSupport(request: PassageSupportRequest): PassageSupportReview;
}

/** What verification asks a saved-record reader about one claim (PB-058). */
export interface SavedRecordRequest {
  fieldId: string;
  /** The stored source the fact cites. */
  source: SourceRecord;
  /** The fact's locator, e.g. `OBJECTID 90979` or `FLD_AR_ID 06019C_1414`. */
  locator: string;
  /** The task's validated subject, so a record can be tied to the subject parcel. */
  subject: ResearchRequest['subject'];
}

/**
 * The reader's answer. `not-mine` means the reader holds no saved record for
 * this source, and verification goes on as if no reader were configured.
 */
export type SavedRecordDerivation =
  | { outcome: 'not-mine' }
  /** The reader holds the source but cannot read it as saved (missing, changed bytes, bad shape). */
  | { outcome: 'unreadable'; reason: string }
  /** The record was read, but it does not yield a value for this field and locator. */
  | { outcome: 'not-derivable'; reason: string }
  | {
      outcome: 'derived';
      /** The value the record yields for the field, by the rule that produced the fact. */
      value: string;
      /** The saved record's identity: its manifest entry and confirmed SHA-256. */
      recordId: string;
      sha256: string;
      /** Which attributes the value came from, at summary level. */
      rule: string;
    };

/**
 * The injected saved-record boundary (PB-058). A reader re-derives a field's
 * value from a lookup record saved and hash-checked before the run, so a
 * claim citing that record can be confirmed without a support reviewer. Like
 * the reviewer, no reader is coupled to this module; each evaluation case
 * injects one over its own saved sources.
 */
export interface SavedRecordReader {
  name: string;
  version: string;
  rederive(request: SavedRecordRequest): SavedRecordDerivation;
}

/** What verification asks a re-deriver about one value computed in code (PB-057). */
export interface DerivationRequest {
  fieldId: string;
  /** The computed fact, derivation `arithmetic-from-cited-inputs` or `computed-by-tool`. */
  fact: ProposedFact;
  /** The task's stored evidence, read-only: where the re-deriver confirms its inputs. */
  evidence: EvidenceState['evidence'];
}

/**
 * The re-deriver's answer. `not-mine` means it does not know the rule that
 * produced this fact, and verification goes on as if none were configured.
 */
export type DerivationRecomputation =
  | { outcome: 'not-mine' }
  /** An input the rule relies on cannot be confirmed from stored evidence. */
  | { outcome: 'inputs-unconfirmed'; reason: string }
  | {
      outcome: 'recomputed';
      /** The value the rule gives from the confirmed inputs. */
      value: string;
      /** The rule and its inputs, at summary level. */
      rule: string;
      /** The stored evidence items the inputs were confirmed from. */
      inputEvidenceIds: string[];
    };

/**
 * The injected derivation boundary (PB-057). A re-deriver re-runs the rule
 * that computed a value from inputs it confirms in stored evidence, so the
 * value is judged as a derivation rather than as a quotation. Like the
 * reviewer and the saved-record reader, none is coupled to this module.
 */
export interface DerivationRederiver {
  name: string;
  version: string;
  recompute(request: DerivationRequest): DerivationRecomputation;
}

/**
 * PB-057: a quotation states no value for its field when its value is the
 * whole quoted passage and no typed value is mapped to it. A fact with the
 * quotation derivation whose value is a shorter span (as a document
 * researcher may propose) still claims that span and is reviewed.
 */
const statesNoValue = (fact: ProposedFact, typedValue: FindingValue | undefined): boolean =>
  fact.derivation === 'direct-source-quotation' &&
  typedValue === undefined &&
  normalizeQuoted(fact.value) === normalizeQuoted(fact.supportingPassage);

/** The request source a stage records for customer-supplied values. */
const isRequestSource = (source: SourceRecord): boolean =>
  source.citation.startsWith('inputs/research-request.json');

/**
 * A review call that returned no verdict (PB-051). A reviewer reports one by
 * throwing an error that carries a `supportReviewFailure` property of this
 * shape. The claim it was reviewing is then `unverifiable` — the verdict a
 * claim already gets when no reviewer is configured — its check note names
 * the category, and verification goes on to the next claim. A failure is
 * never a judgment of the passage: it cannot produce `verified`,
 * `unsupported`, or `contradicted`.
 *
 * Any other error from a reviewer is not a review failure and propagates
 * unchanged, failing the verification run as before.
 */
export interface SupportReviewFailure {
  /**
   * The reviewer's fixed name for what went wrong, e.g. `rate-limited`.
   * A lower-case slug of at most 64 characters; it is copied into the record,
   * so anything else is refused rather than recorded.
   */
  category: string;
  /**
   * True when the reviewer made no call for this claim because an earlier
   * failure of this category had already stopped it.
   */
  skipped: boolean;
}

const REVIEW_FAILURE_CATEGORY = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** The review failure an error carries, or undefined when it carries none. */
export function supportReviewFailureOf(error: unknown): SupportReviewFailure | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const carried: unknown = (error as { supportReviewFailure?: unknown }).supportReviewFailure;
  if (typeof carried !== 'object' || carried === null) return undefined;
  const { category, skipped } = carried as { category?: unknown; skipped?: unknown };
  if (
    typeof category !== 'string' ||
    category.length > 64 ||
    !REVIEW_FAILURE_CATEGORY.test(category)
  ) {
    return undefined;
  }
  return { category, skipped: skipped === true };
}

/** How many review calls of one run ended in each kind of failure. */
export interface SupportReviewFailureCount extends SupportReviewFailure {
  count: number;
}

/** One sentence for a record's limitations: how many reviews failed, and why. */
export function describeSupportReviewFailures(
  failures: readonly SupportReviewFailureCount[],
): string {
  const list = (skipped: boolean): { total: number; categories: string } => {
    const matching = failures.filter((entry) => entry.skipped === skipped);
    return {
      total: matching.reduce((sum, entry) => sum + entry.count, 0),
      categories: matching.map((entry) => `${entry.category}: ${entry.count}`).join(', '),
    };
  };
  const failed = list(false);
  const skipped = list(true);
  const parts: string[] = [];
  if (failed.total > 0) {
    parts.push(
      `${failed.total} support review ${failed.total === 1 ? 'call' : 'calls'} failed without a verdict (${failed.categories})`,
    );
  }
  if (skipped.total > 0) {
    parts.push(
      `${skipped.total} ${skipped.total === 1 ? 'claim was' : 'claims were'} not sent for review because review calls stopped after an earlier failure (${skipped.categories})`,
    );
  }
  return `${parts.join('; ')}. Each affected claim is unverifiable: a failed or skipped review is not a judgment of its passage.`;
}

/** Options for one verification run. `verifiedOn` is deliberately required. */
export interface ClaimVerificationOptions {
  taskId: string;
  /** Published PB-020 extraction snapshot (verified reader, manifest-bound). */
  extractionPath: string;
  /** Published PB-023 OCR snapshot, exactly when OCR ran for this task. */
  ocrPath?: string;
  /** Explicit typed values to check against their cited evidence. */
  typedValueMappings?: TypedValueMapping[];
  /** Injected support reviewer; without one, support is never asserted. */
  reviewer?: PassageSupportReviewer;
  /** Injected saved-record reader (PB-058); without one, lookup claims stay unverifiable. */
  recordReader?: SavedRecordReader;
  /** Injected derivation re-deriver (PB-057); without one, computed values stay unverifiable. */
  rederiver?: DerivationRederiver;
  /**
   * Packets replaced by a later attempt at the same field (a Lead retry).
   * Each is set aside with its facts, so the field is verified on the
   * attempt that replaced it; a field's last remaining packet is never set
   * aside, and the record names every packet that was.
   */
  supersededPacketIds?: readonly string[];
  /**
   * Required run date hashed into the verification identity — never defaulted
   * to the wall clock, so identical inputs reproduce identical artifacts.
   */
  verifiedOn: IsoDate;
  /**
   * Diagnostic event recorder (PB-048); a recorder failure never affects
   * the deterministic verification or its record.
   */
  diagnostics?: DiagnosticRecorder;
  /** Run identity carried on events for correlation. */
  runId?: string;
}

/** One completed verification run. */
export type ClaimVerificationRun = {
  status: 'completed';
  record: ClaimVerificationRecord;
  /** Absolute path of the published record artifact. */
  recordPath: string;
  recordRelativePath: string;
  /** True when an identical record artifact already existed (repeat/resume). */
  repeated: boolean;
  /** Advisory assessments bridged onto the existing verification contract. */
  assessments: VerificationAssessment[];
  /**
   * Review calls that returned no verdict (PB-051), by category; empty when
   * every review succeeded or no reviewer was configured. The record's
   * limitations carry the same counts.
   */
  reviewFailures: SupportReviewFailureCount[];
};

/** Everything the pure verifier checks against, all from verified reads. */
export interface ClaimVerificationSupport {
  request: ResearchRequest;
  manifest: DocumentManifest;
  state: EvidenceState;
  /** Manifest entries that confirmed their bytes, shaped for the PB-035 locator parser. */
  documents: ReadonlyMap<string, AssignedDocument>;
  /** Per document: the exact stored text at every `page:N` / `line:N` / `ocr-page:N`. */
  locators: ReadonlyMap<string, ReadonlyMap<string, { text: string; lowConfidence: boolean }>>;
}

/**
 * Build the verification support from already-verified reads: the saved
 * request and manifest, and a locator index of every passage the reused
 * PB-020/PB-023 artifacts actually contain, with PB-023's low-confidence
 * flags carried through. Throws when a named artifact fails its hash-bound
 * read or is not bound to this task.
 */
export function buildClaimVerificationSupport(
  context: { root: string; request: ResearchRequest; manifest: DocumentManifest },
  taskId: string,
  extractionPath: string,
  ocrPath: string | null,
): Pick<ClaimVerificationSupport, 'documents' | 'locators'> {
  const extractions = readDocumentExtractionsFromContext(context, taskId, extractionPath);
  const ocr = ocrPath === null ? null : readDocumentOcrFromContext(context, taskId, ocrPath);
  if (ocr !== null && ocr.extractionPath !== extractionPath) {
    throw new Error('OCR artifact was not produced from this extraction snapshot');
  }
  const documents = new Map<string, AssignedDocument>();
  const locators = new Map<string, Map<string, { text: string; lowConfidence: boolean }>>();
  const indexFor = (
    entry: DocumentManifestEntry,
  ): Map<string, { text: string; lowConfidence: boolean }> | undefined => {
    const assigned = assignedShape(entry);
    if (assigned === undefined) return undefined;
    documents.set(entry.documentId, assigned);
    let index = locators.get(entry.documentId);
    if (index === undefined) {
      index = new Map();
      locators.set(entry.documentId, index);
    }
    return index;
  };
  const indexSegments = (extraction: DocumentExtraction): void => {
    const index = indexFor(extraction.baseline);
    if (index === undefined) return;
    for (const segment of extraction.segments) {
      const key =
        segment.page !== undefined
          ? `page:${segment.page}`
          : segment.line !== undefined
            ? `line:${segment.line}`
            : undefined;
      if (key === undefined) continue;
      index.set(key, { text: segment.text, lowConfidence: false });
    }
  };
  extractions.forEach(indexSegments);
  if (ocr !== null) {
    for (const result of ocr.results) {
      const index = indexFor(result.baseline);
      if (index === undefined) continue;
      for (const page of result.pages) {
        if (
          (page.outcome === 'success' || page.outcome === 'low-confidence') &&
          page.text !== undefined
        ) {
          index.set(`ocr-page:${page.page}`, {
            text: page.text,
            lowConfidence: page.outcome === 'low-confidence',
          });
        }
      }
    }
  }
  return { documents, locators };
}

/** A manifest entry that confirmed its bytes, shaped for the PB-035 locator parser. */
function assignedShape(entry: DocumentManifestEntry): AssignedDocument | undefined {
  if (
    entry.status !== 'available' ||
    entry.sha256 === null ||
    entry.sizeBytes === null ||
    entry.format === null
  ) {
    return undefined;
  }
  return {
    documentId: entry.documentId,
    displayName: entry.displayName,
    originalPath: entry.originalPath,
    normalizedPath: entry.normalizedPath,
    format: entry.format,
    sizeBytes: entry.sizeBytes,
    sha256: entry.sha256,
  };
}

/**
 * Check IDs pair the claim ID with a fixed short suffix. Long claim IDs are
 * truncated WITH a digest of the full ID, so two distinct IDs sharing a
 * prefix can never produce the same check ID (the record validator would
 * rightly reject that).
 */
const checkId = (claim: string, check: string): string => {
  const body = `${claim}#${check}`;
  if (body.length <= 128) return body;
  const digest = artifactHash(claim).slice(0, 16);
  return `${claim.slice(0, 128 - digest.length - 1 - check.length - 1)}-${digest}#${check}`;
};

/** Severity order for folding several verdicts into one subject verdict. */
const VERDICT_SEVERITY: Readonly<Record<ClaimVerdict, number>> = {
  verified: 0,
  unverifiable: 1,
  unsupported: 2,
  contradicted: 3,
};

const worstVerdict = (verdicts: ClaimVerdict[]): ClaimVerdict =>
  verdicts.reduce<ClaimVerdict>(
    (worst, verdict) => (VERDICT_SEVERITY[verdict] > VERDICT_SEVERITY[worst] ? verdict : worst),
    'verified',
  );

/** One candidate under verification: the fact, its optional evidence wrapper, its verdict. */
interface CandidateOutcome {
  evidenceId?: string;
  fact: ProposedFact;
  result: CandidateVerification;
}

/**
 * Verify one requested field's stored claims against the support. Pure: the
 * same inputs produce the same subject record, with no clock, no I/O, and no
 * mutation of the state it reads. Exported for focused tests of identities
 * the store itself refuses to persist (wrong task, unrequested fields).
 */
export function verifySubjectClaims(
  subjectId: string,
  support: ClaimVerificationSupport,
  options: {
    typedValueMappings: TypedValueMapping[];
    reviewer: PassageSupportReviewer | null;
    recordReader?: SavedRecordReader | null;
    rederiver?: DerivationRederiver | null;
    supersededPacketIds?: readonly string[];
  },
): SubjectVerification {
  const recordReader = options.recordReader ?? null;
  const rederiver = options.rederiver ?? null;
  const notes: string[] = [];
  const state = setAsideSuperseded(
    support.state,
    subjectId,
    new Set(options.supersededPacketIds ?? []),
    notes,
  );
  const checks: VerificationCheck[] = [];
  // Packet-level failures that do not come from verifyPacketClaims carry
  // their own verdict signal here.
  const earlySignals: ClaimVerdict[] = [];

  // More than one packet PROPOSING for one field is an ambiguity
  // verification will not paper over: the subject cannot be verified while
  // it stands. A packet that proposes nothing — an honest not-found,
  // unavailable, or requires-document reply carries no value, no facts, and
  // no conflicts — is not a candidate to choose between (PB-076: a
  // follow-up pass under a hand-supplied document supersedes the refused
  // attempt's not-found), so only packets that propose a value, a fact, or
  // a conflict make verification ambiguous. Every packet still gets its
  // form checks and is named in the record.
  const packets = state.packets
    .filter((entry) => entry.catalogRowId === subjectId)
    .sort((a, b) => (a.packetId < b.packetId ? -1 : a.packetId > b.packetId ? 1 : 0));
  const proposing = packets.filter(
    (entry) =>
      entry.proposedFacts.length > 0 ||
      entry.value !== undefined ||
      entry.resolutionStatus === 'conflicting',
  );
  if (proposing.length > 1) {
    checks.push(
      makeCheck(
        checkId(subjectId, 'single-proposal'),
        'source-consistency',
        false,
        `${proposing.length} stored packets propose for ${subjectId}; verification refuses to choose between them.`,
      ),
    );
    earlySignals.push('unverifiable');
  }
  // The field's current proposal: the latest proposing packet, or — when
  // nothing proposes — the field's own (negative-status) packet.
  const packet = proposing[proposing.length - 1] ?? packets[0];
  const field = getField(subjectId) ?? undefined;

  // Every stored evidence item and every packet-proposed fact is a claim.
  // The store may legally hold the SAME fact under two evidence IDs; one fact
  // is one candidate, with its additional evidence IDs named in a note.
  const evidenceItems = state.evidence
    .filter((item) => item.subjectId === subjectId)
    .sort((a, b) => (a.evidenceId < b.evidenceId ? -1 : a.evidenceId > b.evidenceId ? 1 : 0));
  const claims = new Map<string, { fact: ProposedFact; evidenceIds: string[] }>();
  for (const item of evidenceItems) {
    const known = claims.get(item.fact.factId);
    if (known !== undefined) {
      known.evidenceIds.push(item.evidenceId);
      continue;
    }
    claims.set(item.fact.factId, { fact: item.fact, evidenceIds: [item.evidenceId] });
  }
  const coveredFactIds = new Set(claims.keys());
  const bareFacts = packet
    ? packet.proposedFacts.filter((fact) => !coveredFactIds.has(fact.factId))
    : [];
  for (const claim of claims.values()) {
    if (claim.evidenceIds.length > 1) {
      notes.push(
        `Fact ${claim.fact.factId} is stored under ${claim.evidenceIds.length} evidence items (${claim.evidenceIds.join(', ')}); it is checked once, as one claim.`,
      );
    }
  }
  for (const fact of bareFacts) {
    notes.push(
      `Fact ${fact.factId} is proposed in packet ${packet!.packetId} without a stored evidence item; it is checked as proposed, not as stored evidence.`,
    );
  }

  const typedByFact = new Map<string, FindingValue>();
  for (const mapping of options.typedValueMappings) {
    const item = evidenceItems.find((candidate) => candidate.evidenceId === mapping.evidenceId);
    if (item !== undefined) typedByFact.set(item.fact.factId, mapping.value);
  }

  const candidates: CandidateOutcome[] = [];
  for (const claim of claims.values()) {
    candidates.push(
      verifyCandidate(
        subjectId,
        claim.evidenceIds[0]!,
        claim.fact,
        field,
        typedByFact.get(claim.fact.factId),
        support,
        packet,
        options.reviewer,
        recordReader,
        rederiver,
      ),
    );
  }
  for (const fact of bareFacts) {
    candidates.push(
      verifyCandidate(
        subjectId,
        undefined,
        fact,
        field,
        typedByFact.get(fact.factId),
        support,
        packet,
        options.reviewer,
        recordReader,
        rederiver,
      ),
    );
  }
  candidates.sort((a, b) =>
    a.fact.factId < b.fact.factId ? -1 : a.fact.factId > b.fact.factId ? 1 : 0,
  );

  // Conflicts are verified independently; candidates keep their own verdicts.
  const candidateByEvidence = new Map(
    candidates
      .filter(
        (entry): entry is CandidateOutcome & { evidenceId: string } =>
          entry.evidenceId !== undefined,
      )
      .map((entry) => [entry.evidenceId, entry]),
  );
  const storedConflicts = [
    ...state.conflicts.filter((conflict) => conflict.subjectId === subjectId),
    ...(packet !== undefined
      ? packet.conflicts.filter((conflict) => conflict.subjectId === subjectId)
      : []),
  ];
  const seenConflicts = new Set<string>();
  const conflicts: ConflictVerification[] = storedConflicts
    .sort((a, b) => (a.conflictId < b.conflictId ? -1 : 1))
    .filter((conflict) => {
      if (seenConflicts.has(conflict.conflictId)) return false;
      seenConflicts.add(conflict.conflictId);
      return true;
    })
    .map((conflict) => verifyConflict(conflict, candidateByEvidence));

  // A value supplied by the request is never verified by itself, but it does
  // not hold back a field whose other evidence verified that same value.
  const verifiedValues = new Set(
    candidates
      .filter((entry) => entry.result.verdict === 'verified' && entry.result.basis !== 'request')
      .map((entry) => normalizeQuoted(entry.fact.value)),
  );
  const setAside = (entry: CandidateOutcome): boolean =>
    entry.result.basis === 'request' &&
    entry.result.verdict !== 'verified' &&
    verifiedValues.has(normalizeQuoted(entry.fact.value));
  for (const entry of candidates.filter(setAside)) {
    notes.push(
      `Fact ${entry.fact.factId} restates the request's own value, which other evidence verified; it is kept as ${entry.result.verdict} and does not set the field's verdict.`,
    );
  }
  // PB-057: a quotation with no typed value states no value for the field.
  // One that passed its deterministic checks was not reviewed and does not
  // set the field's verdict; one that failed a check still counts.
  const unreviewed = candidates.filter((entry) => entry.result.claimsValue === false);
  if (unreviewed.length > 0) {
    notes.push(
      `${unreviewed.length === 1 ? 'Quotation' : 'Quotations'} ${unreviewed.map((entry) => entry.fact.factId).join(', ')} ${unreviewed.length === 1 ? 'states' : 'state'} no value for ${subjectId}: checked for source and wording only, not sent for support review, and ${unreviewed.length === 1 ? 'it does' : 'they do'} not set the field's verdict.`,
    );
  }
  const counted = candidates.filter(
    (entry) => !setAside(entry) && entry.result.claimsValue !== false,
  );

  // Packet-level claims: status form, the substantive limit of negative
  // statuses, and — for value-bearing statuses — that the packet value is
  // anchored in a VERIFIED candidate carrying that exact value.
  const signals: ClaimVerdict[] = counted.map((entry) => entry.result.verdict);
  signals.push(...earlySignals);
  signals.push(...conflicts.map((conflict) => conflict.verdict));
  if (packet !== undefined) {
    const packetOutcome = verifyPacketClaims(packet, field, counted, unreviewed, state);
    checks.push(...packetOutcome.checks);
    // Failed packet checks carry their own verdicts, as do the anchored facts
    // of a value-bearing packet.
    signals.push(...packetOutcome.failureSignals);
    signals.push(...packetOutcome.anchorSignals);
  }
  // PB-057: a field whose every candidate is a quotation that claims no value,
  // with no value-bearing packet, has no claim to verify. It is unverifiable,
  // and no review call is made for it.
  const claimsNoValue = (entry: CandidateOutcome): boolean =>
    statesNoValue(entry.fact, typedByFact.get(entry.fact.factId));
  const valueBearingPacket =
    packet !== undefined &&
    (packet.resolutionStatus === 'evidenced' || packet.resolutionStatus === 'derived') &&
    packet.value !== undefined;
  if (candidates.length > 0 && candidates.every(claimsNoValue) && !valueBearingPacket) {
    const failedChecks = candidates.length - unreviewed.length;
    checks.push(
      makeCheck(
        checkId(subjectId, 'no-claim'),
        'catalog-rule',
        false,
        `no value is claimed for ${subjectId}: ${candidates.length} ${candidates.length === 1 ? 'quotation was' : 'quotations were'} checked for source and wording only${failedChecks > 0 ? `, and ${failedChecks} failed those checks and keep ${failedChecks === 1 ? 'its verdict' : 'their verdicts'}` : ''}; no support review was made.`,
      ),
    );
    signals.push('unverifiable');
  }
  if (signals.length === 0) {
    // No packet and no candidate produced a signal; the conflict checks or
    // scope checks that built this subject always leave at least one.
    signals.push('unverifiable');
  }

  return {
    subjectId,
    packetIds: packets.map((entry) => entry.packetId),
    ...(packet !== undefined ? { resolutionStatus: packet.resolutionStatus } : {}),
    verdict: worstVerdict(signals),
    candidates: candidates.map((entry) => entry.result),
    conflicts,
    checks,
    notes,
  };
}

/**
 * The store as one subject's verification sees it: packets the caller
 * declared superseded for this field are set aside with the evidence for
 * their facts, as long as another packet for the field remains. Each one
 * set aside, or kept because it was the last, is named in a note.
 */
function setAsideSuperseded(
  state: EvidenceState,
  subjectId: string,
  superseded: ReadonlySet<string>,
  notes: string[],
): EvidenceState {
  if (superseded.size === 0) return state;
  const forField = state.packets.filter((entry) => entry.catalogRowId === subjectId);
  const named = forField.filter((entry) => superseded.has(entry.packetId));
  if (named.length === 0) return state;
  if (named.length === forField.length) {
    notes.push(
      `Every stored packet for ${subjectId} was named superseded (${named.map((entry) => entry.packetId).join(', ')}); none was set aside, since a superseded packet needs a later attempt that replaced it.`,
    );
    return state;
  }
  const dropFacts = new Set(
    named.flatMap((entry) => entry.proposedFacts.map((fact) => fact.factId)),
  );
  const dropped = state.evidence.filter(
    (item) => item.subjectId === subjectId && dropFacts.has(item.fact.factId),
  );
  notes.push(
    `${named.length === 1 ? 'Packet' : 'Packets'} ${named.map((entry) => entry.packetId).join(', ')} ${named.length === 1 ? 'was' : 'were'} replaced by a later attempt at ${subjectId} and set aside with ${dropped.length} evidence ${dropped.length === 1 ? 'item' : 'items'}; ${named.length === 1 ? 'it was' : 'they were'} not verified.`,
  );
  const droppedIds = new Set(dropped.map((item) => item.evidenceId));
  return {
    ...state,
    packets: state.packets.filter((entry) => !named.includes(entry)),
    evidence: state.evidence.filter((item) => !droppedIds.has(item.evidenceId)),
  };
}

/** Status-form, substantive-negative, and value-anchor checks for one packet. */
function verifyPacketClaims(
  packet: ResearchPacket,
  field: CatalogField | undefined,
  candidates: readonly CandidateOutcome[],
  /** Quotations that claim no value (PB-057): never anchors that verify. */
  unreviewed: readonly CandidateOutcome[],
  state: EvidenceState,
): { checks: VerificationCheck[]; anchorSignals: ClaimVerdict[]; failureSignals: ClaimVerdict[] } {
  // Task identity, re-proven on read: the packet must echo a registered
  // assignment exactly. The store enforces this on write; a record that lost
  // its assignment (or a tampered one) can never verify here.
  const assignment = state.assignments.find((entry) => entry.taskId === packet.task.taskId);
  if (assignment === undefined || stableStringify(assignment) !== stableStringify(packet.task)) {
    return {
      checks: [
        makeCheck(
          checkId(packet.packetId, 'task-identity'),
          'source-consistency',
          false,
          'the packet does not echo any registered assignment of this task exactly.',
        ),
      ],
      anchorSignals: [],
      failureSignals: ['unverifiable'],
    };
  }
  const result: VerificationCheck[] = [];
  const anchorSignals: ClaimVerdict[] = [];
  // Every failed check states its own verdict structurally, next to the
  // check itself — the verdict never rides on re-parsing the note prose.
  const failureSignals: ClaimVerdict[] = [];
  const add = (
    suffix: string,
    passed: boolean,
    note: string,
    method: VerificationMethod = 'catalog-rule',
    verdictIfFailed: ClaimVerdict = 'unsupported',
  ): void => {
    result.push(makeCheck(checkId(packet.packetId, suffix), method, passed, note));
    if (!passed) failureSignals.push(verdictIfFailed);
  };
  const hasLimitation = packet.limitations.inputLimitations.length > 0;
  switch (packet.resolutionStatus) {
    case 'not-found':
      add(
        'status-form',
        hasLimitation && (packet.authoritiesSearched.length > 0 || packet.sources.length > 0),
        'a not-found record must name what was searched and say out loud that absence in the supplied record is not absence in the world.',
      );
      add(
        'substantive',
        false,
        'a not-found claim cannot be verified from supplied records; an incomplete search is never a verified absence.',
        'passage-support',
        'unverifiable',
      );
      break;
    case 'unavailable':
      add(
        'status-form',
        packet.sources.length > 0 && hasLimitation,
        'an unavailable record must name the holding source and say why it could not be read.',
      );
      add(
        'substantive',
        false,
        'an unavailable claim cannot be verified here; reading the holding source belongs to source retrieval (PB-039).',
        'passage-support',
        'unverifiable',
      );
      break;
    case 'not-applicable':
      add(
        'status-form',
        packet.sources.length > 0 || (packet.proposedFacts.length > 0 && hasLimitation),
        'a not-applicable record must rest on sources or on explained facts.',
      );
      add(
        'substantive',
        false,
        'a not-applicable claim cannot be verified from supplied records without a support review of its reasons.',
        'passage-support',
        'unverifiable',
      );
      break;
    case 'requires-document':
      add(
        'status-form',
        packet.openQuestions.length > 0 && hasLimitation,
        'a requires-document record must say which document would answer and what blocked the search.',
      );
      add(
        'substantive',
        false,
        'a requires-document claim cannot be verified; it defers the answer to a document that is not here.',
        'passage-support',
        'unverifiable',
      );
      break;
    case 'not-researched':
      add(
        'status-form',
        false,
        'not-researched is internal workspace state, not a claim; there is nothing to verify.',
        'catalog-rule',
        'unverifiable',
      );
      break;
    case 'evidenced':
    case 'derived': {
      if (field === undefined) {
        add('status-form', false, `field ${String(packet.catalogRowId)} is not in the catalog.`);
      }
      const value = packet.value;
      if (value === undefined) {
        add(
          'value-anchor',
          false,
          `packet ${packet.packetId} claims ${packet.resolutionStatus} without a value.`,
        );
        break;
      }
      // A reading of a quotation restates a span of that quotation, so a fact
      // whose value contains the packet value carries it. The verdict still
      // follows that fact's own verification, typed value and review included.
      const wanted = normalizeQuoted(value);
      const carries = (entry: CandidateOutcome): boolean => {
        const factValue = normalizeQuoted(entry.fact.value);
        return wanted !== '' && carriesValue(factValue, wanted);
      };
      const carrying = candidates.filter(carries);
      const carryingUnreviewed = unreviewed.filter(carries);
      // An empty list ("none found", e.g. no overlay zone applies) has no
      // item to carry: it stands on the reviewed facts that state the
      // absence, each checked against the empty list as its typed value,
      // and its verdict follows all of them. With no reviewed fact, nothing
      // verifies it.
      if (carrying.length === 0 && isEmptyList(field, value)) {
        if (candidates.length === 0) {
          add(
            'value-anchor',
            false,
            'the packet states an empty list, but no reviewed fact states the absence; nothing verifies it.',
            'catalog-rule',
            'unverifiable',
          );
          break;
        }
        add(
          'value-anchor',
          true,
          `the packet states an empty list; its verdict follows the ${candidates.length === 1 ? 'fact' : 'facts'} stating the absence (${candidates.map((entry) => entry.fact.factId).join(', ')}).`,
        );
        anchorSignals.push(...candidates.map((entry) => entry.result.verdict));
        break;
      }
      // A list value is a JSON array, and its items are read from different
      // lines, so no one fact carries the whole list. Each item must then be
      // carried by its own reviewed fact, and the verdict follows all of them.
      const items = carrying.length === 0 ? listItems(field, value) : undefined;
      if (items !== undefined) {
        const missing: string[] = [];
        const anchors = new Set<CandidateOutcome>();
        for (const item of items) {
          const wantedItem = normalizeQuoted(item);
          const itemCarriers = candidates.filter((entry) => {
            const factValue = normalizeQuoted(entry.fact.value);
            return carriesValue(factValue, wantedItem);
          });
          if (itemCarriers.length === 0) missing.push(item);
          for (const entry of itemCarriers) anchors.add(entry);
        }
        if (missing.length > 0) {
          add(
            'value-anchor',
            false,
            `the packet list has ${missing.length === 1 ? 'an item' : 'items'} no reviewed fact carries (${missing.map((item) => JSON.stringify(item)).join(', ')}); nothing verifies ${missing.length === 1 ? 'it' : 'them'}.`,
          );
          break;
        }
        const anchored = [...anchors];
        add(
          'value-anchor',
          true,
          `each of the packet list's ${items.length} items restates a proposed fact (${anchored.map((entry) => entry.fact.factId).join(', ')}); its verdict follows their verification.`,
        );
        anchorSignals.push(...anchored.map((entry) => entry.result.verdict));
        break;
      }
      if (carrying.length === 0 && carryingUnreviewed.length > 0) {
        // PB-057: a packet value anchored only in quotations that claim no
        // value rests on nothing that was reviewed, so nothing verifies it.
        add(
          'value-anchor',
          false,
          `the packet value is carried only by ${carryingUnreviewed.length === 1 ? 'quotation' : 'quotations'} ${carryingUnreviewed.map((entry) => entry.fact.factId).join(', ')}, which ${carryingUnreviewed.length === 1 ? 'claims' : 'claim'} no value and ${carryingUnreviewed.length === 1 ? 'was' : 'were'} not reviewed; nothing verifies it.`,
          'catalog-rule',
          'unverifiable',
        );
        break;
      }
      if (carrying.length === 0) {
        add(
          'value-anchor',
          false,
          'the packet value is not carried by any proposed fact; nothing verifies it.',
        );
        break;
      }
      // Anchoring and verdict are separate questions: the anchor check proves
      // the packet value restates one of its own facts, and the subject
      // verdict then follows THAT fact's verification outcome — never ahead
      // of it, and never upgraded by the anchoring alone.
      add(
        'value-anchor',
        true,
        `the packet value restates ${carrying.length === 1 ? 'proposed fact' : 'proposed facts'} ${carrying.map((entry) => entry.fact.factId).join(', ')}; its verdict follows their verification.`,
      );
      anchorSignals.push(...carrying.map((entry) => entry.result.verdict));
      break;
    }
    case 'conflicting': {
      if (field === undefined) {
        add('status-form', false, `field ${String(packet.catalogRowId)} is not in the catalog.`);
      }
      if (packet.conflicts.length === 0) {
        add(
          'status-form',
          false,
          `packet ${packet.packetId} claims conflicting without a conflict record.`,
        );
      }
      break;
    }
  }
  return { checks: result, anchorSignals, failureSignals };
}

/**
 * The items of a list field's packet value, when it is a JSON array of
 * nonblank strings with at least one item; otherwise undefined, and the
 * value is anchored as text like any other.
 */
function listItems(field: CatalogField | undefined, value: string): string[] | undefined {
  if (field?.valueKind !== 'list') return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return undefined;
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length === 0 ||
    !parsed.every((item) => typeof item === 'string' && normalizeQuoted(item) !== '')
  ) {
    return undefined;
  }
  return parsed as string[];
}

/** True when a list field's packet value is the empty JSON list `[]`. */
function isEmptyList(field: CatalogField | undefined, value: string): boolean {
  if (field?.valueKind !== 'list') return false;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.length === 0;
  } catch {
    return false;
  }
}

/** Verify one conflict record: both sides verified AND genuinely different. */
function verifyConflict(
  conflict: { conflictId: string; evidenceIds: readonly string[] },
  candidateByEvidence: ReadonlyMap<string, CandidateOutcome>,
): ConflictVerification {
  const cited = conflict.evidenceIds.map((evidenceId) => candidateByEvidence.get(evidenceId));
  const resolved = cited.every((entry) => entry !== undefined);
  const allVerified = resolved && cited.every((entry) => entry!.result.verdict === 'verified');
  const values = cited.map((entry) =>
    entry === undefined ? '' : normalizeQuoted(entry.fact.value),
  );
  const distinct = new Set(values).size >= 2;
  const passed = allVerified && distinct;
  return {
    conflictId: conflict.conflictId,
    verdict: passed ? 'verified' : allVerified ? 'unsupported' : 'unverifiable',
    checks: [
      makeCheck(
        checkId(conflict.conflictId, 'conflict-support'),
        'passage-support',
        passed,
        passed
          ? `all ${conflict.evidenceIds.length} cited candidates verified independently and their values genuinely differ; the conflict is preserved, not resolved.`
          : allVerified
            ? 'the cited candidates verify to the same value, so the recorded disagreement is not supported.'
            : 'not every cited candidate verified; the conflict record cannot be confirmed.',
      ),
    ],
  };
}

/** Verify one proposed fact against its cited source, locator, passage, and field. */
function verifyCandidate(
  subjectId: string,
  evidenceId: string | undefined,
  fact: ProposedFact,
  field: CatalogField | undefined,
  typedValue: FindingValue | undefined,
  support: ClaimVerificationSupport,
  packet: ResearchPacket | undefined,
  reviewer: PassageSupportReviewer | null,
  recordReader: SavedRecordReader | null,
  rederiver: DerivationRederiver | null,
): CandidateOutcome {
  const checks: VerificationCheck[] = [];
  const add = (suffix: string, method: VerificationMethod, passed: boolean, note: string): void => {
    checks.push(makeCheck(checkId(fact.factId, suffix), method, passed, note));
  };
  let basis: ClaimBasis | undefined;
  let claimsNoValue = false;
  const candidate = (verdict: ClaimVerdict, lowConfidenceOcr: boolean): CandidateOutcome => ({
    ...(evidenceId !== undefined ? { evidenceId } : {}),
    fact,
    result: {
      ...(evidenceId !== undefined ? { evidenceId } : {}),
      factId: fact.factId,
      sourceId: fact.sourceId,
      ...(fact.supportingLocator !== undefined ? { locator: fact.supportingLocator } : {}),
      lowConfidenceOcr,
      ...(basis !== undefined ? { basis } : {}),
      ...(claimsNoValue ? { claimsValue: false as const } : {}),
      verdict,
      checks,
    },
  });

  // A saved lookup record (PB-058): the value is re-derived from the
  // hash-checked record by the rule that produced it, and no reviewer is asked.
  const fromSavedRecord = (
    derived: Exclude<SavedRecordDerivation, { outcome: 'not-mine' }>,
  ): CandidateOutcome => {
    if (derived.outcome === 'unreadable') {
      add(
        'record',
        'source-consistency',
        false,
        `the saved record cannot be read: ${trimNote(derived.reason)}`,
      );
      return candidate('unverifiable', false);
    }
    if (derived.outcome === 'not-derivable') {
      add(
        'record',
        'derivation-recomputed',
        false,
        `the saved record does not yield this field: ${trimNote(derived.reason)}`,
      );
      return candidate('unsupported', false);
    }
    add(
      'record',
      'source-consistency',
      true,
      `${fact.supportingLocator} resolves to saved record ${derived.recordId} (sha256 ${derived.sha256}), re-read and hash-checked by ${recordReader!.name} ${recordReader!.version}.`,
    );
    const matches = normalizeQuoted(derived.value) === normalizeQuoted(fact.value);
    add(
      'rederived',
      'derivation-recomputed',
      matches,
      matches
        ? `re-derived from the record (${trimNote(derived.rule)}): the value matches.`
        : `re-derived from the record (${trimNote(derived.rule)}): the record gives "${trimNote(derived.value)}", not the claimed value.`,
    );
    if (!matches) return candidate('contradicted', false);
    if (typedValue !== undefined) {
      const typed = checkTypedValue(typedValue, field, normalizeQuoted(derived.value), false);
      add('typed', 'catalog-rule', typed.passed, typed.note);
      if (!typed.passed) return candidate(typed.verdictIfFailed, false);
    }
    return candidate('verified', false);
  };

  // Scope: the subject must be a requested field of this task (the store
  // enforces this on write; verification re-proves it on read).
  if (!support.request.requestedFieldIds.includes(subjectId)) {
    add('scope', 'source-consistency', false, `${subjectId} is outside the requested scope`);
    return candidate('unverifiable', false);
  }

  // Source identity: the fact's source must exist and be exactly the cited document.
  const source = support.state.sources.find((entry) => entry.sourceId === fact.sourceId);
  const locator = fact.supportingLocator;
  let assigned: AssignedDocument | undefined;
  let locatorKey: string | undefined;
  if (locator !== undefined) {
    for (const document of support.documents.values()) {
      const key = locatorKeyFor(locator, document);
      if (key !== undefined) {
        assigned = document;
        locatorKey = key;
        break;
      }
    }
  }
  if (source === undefined) {
    add(
      'source',
      'source-consistency',
      false,
      `source ${fact.sourceId} cannot be retrieved from the store`,
    );
    return candidate('unverifiable', false);
  }
  if (isRequestSource(source)) {
    basis = 'request';
    const supplied = requestValueAt(support.request, locator);
    const matches =
      supplied !== undefined && normalizeQuoted(supplied) === normalizeQuoted(fact.value);
    add(
      'request',
      'source-consistency',
      matches,
      matches
        ? `the value is the request's own ${locator}.`
        : supplied === undefined
          ? `the request has no value at ${locator ?? '(no locator)'}, so the claimed request value cannot be found`
          : `the request's ${locator} is not the claimed value`,
    );
    if (!matches) return candidate('unsupported', false);
    add(
      'request-only',
      'source-consistency',
      false,
      'a value the request supplied is not evidence of itself; it stays unverifiable unless other evidence confirms it',
    );
    return candidate('unverifiable', false);
  }
  if (locator === undefined || locator.trim() === '') {
    add(
      'locator',
      'source-consistency',
      false,
      'the fact cites no locator, so its passage cannot be retrieved',
    );
    return candidate('unverifiable', false);
  }
  if (assigned === undefined && recordReader !== null) {
    const derived = recordReader.rederive({
      fieldId: subjectId,
      source,
      locator,
      subject: support.request.subject,
    });
    if (derived.outcome !== 'not-mine') {
      basis = 'saved-record';
      return fromSavedRecord(derived);
    }
  }
  basis = 'document-passage';
  const resolvedRef = assigned !== undefined ? documentRef(assigned) : undefined;
  if (assigned === undefined || resolvedRef === undefined || source.citation !== resolvedRef) {
    add(
      'source',
      'source-consistency',
      false,
      assigned === undefined || resolvedRef === undefined
        ? `the cited locator ${locator} does not resolve to any confirmed document of this task`
        : `the fact's source ${fact.sourceId} is not the cited document ${resolvedRef}`,
    );
    return candidate('unverifiable', false);
  }
  add(
    'source',
    'source-consistency',
    true,
    `source ${fact.sourceId} is the manifest-confirmed document ${resolvedRef}.`,
  );

  // Retrieval through the hash-bound artifacts.
  const stored = support.locators.get(assigned.documentId)?.get(locatorKey!);
  if (stored === undefined) {
    add(
      'locator',
      'source-consistency',
      false,
      `the cited locator ${locator} does not resolve in the verified artifacts`,
    );
    return candidate('unverifiable', false);
  }
  if (stored.lowConfidence) {
    add(
      'ocr',
      'passage-support',
      false,
      'the cited text comes from a low-confidence OCR page and cannot be retrieved reliably',
    );
    return candidate('unverifiable', true);
  }

  // A value computed in code is judged as a derivation (PB-057): its passage
  // states the arithmetic, it is not a quotation, so the verbatim check does
  // not apply. It verifies only when an injected re-deriver re-runs the rule
  // from inputs confirmed in stored evidence and gets the same value.
  if (
    fact.derivation === 'arithmetic-from-cited-inputs' ||
    fact.derivation === 'computed-by-tool'
  ) {
    basis = 'derivation';
    const recomputed =
      rederiver === null
        ? undefined
        : rederiver.recompute({ fieldId: subjectId, fact, evidence: support.state.evidence });
    if (recomputed === undefined || recomputed.outcome === 'not-mine') {
      add(
        'derivation',
        'derivation-recomputed',
        false,
        `derivation ${fact.derivation} is not re-runnable by this service, so the claim cannot be verified`,
      );
      return candidate('unverifiable', false);
    }
    if (recomputed.outcome === 'inputs-unconfirmed') {
      add(
        'derivation',
        'derivation-recomputed',
        false,
        `the inputs of derivation ${fact.derivation} cannot be confirmed from stored evidence, so the claim cannot be verified: ${trimNote(recomputed.reason)}`,
      );
      return candidate('unverifiable', false);
    }
    const matches = normalizeQuoted(recomputed.value) === normalizeQuoted(fact.value);
    add(
      'derivation',
      'derivation-recomputed',
      matches,
      `re-ran ${trimNote(recomputed.rule)} with ${rederiver!.name} ${rederiver!.version}, from stored evidence ${recomputed.inputEvidenceIds.join(', ')}: ${matches ? 'the value matches' : `the rule gives "${trimNote(recomputed.value)}", not the claimed value`}.`,
    );
    if (!matches) return candidate('contradicted', false);
    if (typedValue !== undefined) {
      const typed = checkTypedValue(typedValue, field, normalizeQuoted(recomputed.value), false);
      add('typed', 'catalog-rule', typed.passed, typed.note);
      if (!typed.passed) return candidate(typed.verdictIfFailed, false);
    }
    return candidate('verified', false);
  }

  // Verbatim quotation, then value containment within the cited passage only.
  const passage = normalizeQuoted(fact.supportingPassage);
  const storedText = normalizeQuoted(stored.text);
  if (passage === '' || !storedText.includes(passage)) {
    add(
      'verbatim',
      'passage-support',
      false,
      `the supporting passage is not a verbatim quote of ${locator}`,
    );
    return candidate('unsupported', false);
  }
  add('verbatim', 'passage-support', true, `the passage is a verbatim quote of ${locator}.`);
  if (!carriesValue(passage, normalizeQuoted(fact.value))) {
    add(
      'value',
      'passage-support',
      false,
      'the proposed value does not appear inside the cited passage; appearing elsewhere in the document does not support the claim',
    );
    return candidate('unsupported', false);
  }
  add('value', 'passage-support', true, 'the proposed value is contained in the cited passage.');

  // A quotation with no typed value states no value for the field (PB-057):
  // its value is the passage itself. It was checked for source and wording,
  // is not sent for review, and does not set the field's verdict.
  if (statesNoValue(fact, typedValue)) {
    claimsNoValue = true;
    add(
      'claim',
      'catalog-rule',
      false,
      'the quotation states no value for the field (no typed value was mapped to it); it passed the source, locator, and verbatim checks, was not sent for support review, and does not set the field verdict',
    );
    return candidate('unverifiable', false);
  }

  // Explicit typed value, when the caller supplied one for this evidence.
  if (typedValue !== undefined) {
    const typed = checkTypedValue(typedValue, field, passage, reviewer !== null);
    add('typed', 'catalog-rule', typed.passed, typed.note);
    if (!typed.passed) return candidate(typed.verdictIfFailed, false);
  }

  // Support is not containment: the field question goes to the reviewer.
  if (reviewer === null) {
    add(
      'review',
      'passage-support',
      false,
      'support review is not configured; containment alone never verifies a claim',
    );
    return candidate('unverifiable', false);
  }
  let review: PassageSupportReview;
  try {
    review = reviewer.reviewSupport({
      fieldId: subjectId,
      fieldLabel: field?.label ?? subjectId,
      valueKind: field?.valueKind ?? 'text',
      question: packet?.task.question ?? null,
      resolutionStatus: packet?.resolutionStatus ?? null,
      passage: fact.supportingPassage,
      proposedValue: fact.value,
      typedValue: typedValue ?? null,
    });
  } catch (cause) {
    // A review call that failed is not a verdict on the evidence (PB-051):
    // this one claim stays unverifiable and the rest are still reviewed.
    const failure = supportReviewFailureOf(cause);
    if (failure === undefined) throw cause;
    add(
      'review',
      'passage-support',
      false,
      failure.skipped
        ? `support review was not attempted: review calls stopped after an earlier failure (${failure.category}); the passage was not judged, so the claim is unverifiable`
        : `the support review call failed (${failure.category}) and returned no verdict; the passage was not judged, so the claim is unverifiable`,
    );
    return candidate('unverifiable', false);
  }
  if (review.outcome === 'supports') {
    add('review', 'passage-support', true, `support review: ${trimNote(review.rationale)}`);
    return candidate('verified', false);
  }
  if (review.outcome === 'contradicts') {
    add(
      'review',
      'passage-support',
      false,
      `the passage supports an incompatible value; contradiction preserved: ${trimNote(review.rationale)}`,
    );
    return candidate('contradicted', false);
  }
  add(
    'review',
    'passage-support',
    false,
    `support review found the passage insufficient: ${trimNote(review.rationale)}`,
  );
  return candidate('unsupported', false);
}

/** The request's own value at a `subject.<key>` locator, when it holds a plain one. */
function requestValueAt(request: ResearchRequest, locator: string | undefined): string | undefined {
  const match = locator === undefined ? null : /^subject\.([A-Za-z]+)$/.exec(locator.trim());
  if (match === null) return undefined;
  const value: unknown = (request.subject as Record<string, unknown>)[match[1]!];
  return typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;
}

const trimNote = (text: string): string => {
  const trimmed = text.trim();
  if (trimmed === '') return '(no rationale given)';
  return trimmed.length > 1024 ? `${trimmed.slice(0, 1021)}...` : trimmed;
};

const makeCheck = (
  checkIdValue: string,
  method: VerificationMethod,
  passed: boolean,
  note: string,
): VerificationCheck => ({ checkId: checkIdValue, method, passed, note });

/**
 * Deterministic typed-value rules: the mapping's kind must be the catalog
 * field's kind, and its plain text form must sit inside the cited passage.
 * Kinds with no text form are not deterministically checkable; they pass
 * only under an explicit support review, never on containment.
 */
function checkTypedValue(
  value: FindingValue,
  field: CatalogField | undefined,
  passage: string,
  reviewed: boolean,
): { passed: boolean; verdictIfFailed: ClaimVerdict; note: string } {
  if (field === undefined) {
    return {
      passed: false,
      verdictIfFailed: 'unverifiable',
      note: 'no catalog field exists for this subject; the typed value cannot be checked',
    };
  }
  if (value.kind !== field.valueKind) {
    return {
      passed: false,
      verdictIfFailed: 'unsupported',
      note: `typed value kind ${value.kind} does not match the catalog kind ${field.valueKind} for ${field.id}`,
    };
  }
  const textForm =
    value.kind === 'text'
      ? value.value
      : value.kind === 'number'
        ? String(value.value)
        : value.kind === 'date'
          ? value.value
          : null;
  if (textForm === null) {
    return {
      passed: reviewed,
      verdictIfFailed: 'unverifiable',
      note: reviewed
        ? `typed value kind ${value.kind} has no deterministic text form; its consistency stands on the support review.`
        : `typed value kind ${value.kind} has no deterministic text form; a support review is required before it can pass.`,
    };
  }
  // A number is found as a number: "10,000" states 10000, and "10" does
  // not state 1. Text and dates must stand as whole tokens of the passage.
  const contained =
    value.kind === 'number'
      ? containsNumber(passage, value.value)
      : carriesValue(passage, normalizeQuoted(textForm));
  return {
    passed: contained,
    verdictIfFailed: 'unsupported',
    note: contained
      ? `typed ${value.kind} value appears in the cited passage.`
      : `typed ${value.kind} value does not appear in the cited passage.`,
  };
}

/**
 * Stored source IDs that no confirmed workspace document backs and no saved
 * lookup record resolved for any claim. The request itself is not one: it is
 * checked directly, not retrieved.
 */
function unresolvedSourceRecords(
  support: ClaimVerificationSupport,
  subjects: readonly SubjectVerification[],
): Set<string> {
  const fromRecords = new Set(
    subjects.flatMap((subject) =>
      subject.candidates
        .filter((entry) => entry.basis === 'saved-record')
        .map((entry) => entry.sourceId),
    ),
  );
  const unresolved = new Set<string>();
  const isDocumentSource = (source: SourceRecord): boolean => {
    for (const document of support.documents.values()) {
      if (source.citation === documentRef(document)) return true;
    }
    return false;
  };
  for (const source of support.state.sources) {
    if (
      !isDocumentSource(source) &&
      !fromRecords.has(source.sourceId) &&
      !isRequestSource(source)
    ) {
      unresolved.add(source.sourceId);
    }
  }
  return unresolved;
}

/** Run deterministic claim verification for one saved stakeholder task. */
export function verifyTaskClaims(
  workspacePath: string,
  options: ClaimVerificationOptions,
): ClaimVerificationRun {
  // ── Diagnostics (PB-048): the deterministic verifier emits its boundary
  // events and never lets a recorder failure change the record.
  const emit = makeDiagnosticEmitter(options.diagnostics, {
    taskId: options.taskId,
    ...(options.runId !== undefined ? { runId: options.runId } : {}),
    stage: 'verify-claims',
    redactRoots: [workspacePath.startsWith('/') ? workspacePath : undefined].filter(
      (root): root is string => root !== undefined,
    ),
  });
  const executionId = `verify-claims:${options.taskId}`;
  try {
    const run = verifyTaskClaimsChecked(workspacePath, options, emit, executionId);
    emit({
      severity: 'info',
      category: 'verification',
      code: 'verification.run.completed',
      status: run.repeated ? 'completed' : 'published',
      executionId,
      artifact: { path: run.recordRelativePath, sha256: run.record.stateSha256 },
      detail: {
        repeated: run.repeated,
        counts: { ...run.record.counts },
        reviewer: options.reviewer === undefined ? 'none' : options.reviewer.name,
      },
    });
    return run;
  } catch (cause) {
    emit({
      severity: 'error',
      category: 'verification',
      code: 'verification.run.failed',
      status: 'failed',
      executionId,
      error: normalizeFailure({
        cause,
        stage: 'verify-claims',
        operation: 'verifyTaskClaims',
        // Deterministic and read-only: a failed run changed nothing.
        partialWorkPreserved: true,
        redactRoots: [workspacePath.startsWith('/') ? workspacePath : undefined].filter(
          (root): root is string => root !== undefined,
        ),
      }),
    });
    throw cause;
  }
}

/** The verification body, split out so the entry can emit around it. */
function verifyTaskClaimsChecked(
  workspacePath: string,
  options: ClaimVerificationOptions,
  emit: ReturnType<typeof makeDiagnosticEmitter>,
  executionId: string,
): ClaimVerificationRun {
  emit({
    severity: 'debug',
    category: 'verification',
    code: 'verification.run.started',
    status: 'started',
    executionId,
  });
  const context = readTaskContext(workspacePath, options.taskId);
  // One validated workspace read; the store loads against the same context.
  const state = readEvidenceStoreFromContext(context, options.taskId);
  const support: ClaimVerificationSupport = {
    request: context.request,
    manifest: context.manifest,
    state,
    ...buildClaimVerificationSupport(
      context,
      options.taskId,
      options.extractionPath,
      options.ocrPath ?? null,
    ),
  };
  const typedValueMappings = [...(options.typedValueMappings ?? [])].sort((a, b) =>
    a.evidenceId < b.evidenceId ? -1 : a.evidenceId > b.evidenceId ? 1 : 0,
  );
  const reviewerIdentity: SupportReviewerIdentity | null = options.reviewer
    ? { name: options.reviewer.name, version: options.reviewer.version }
    : null;

  // Subjects: every field with any stored claim (evidence, conflict, or packet).
  const subjectIds = new Set<string>();
  for (const item of state.evidence) subjectIds.add(item.subjectId);
  for (const conflict of state.conflicts) subjectIds.add(conflict.subjectId);
  for (const entry of state.packets) {
    if (entry.catalogRowId !== undefined) subjectIds.add(entry.catalogRowId);
  }
  // Count the review calls that fail (PB-051) on their way to the call site,
  // which turns each into one unverifiable claim. The reviewer is otherwise
  // passed through untouched.
  const failedReviews = new Map<string, SupportReviewFailureCount>();
  const injected = options.reviewer;
  const reviewer: PassageSupportReviewer | null =
    injected === undefined
      ? null
      : {
          name: injected.name,
          version: injected.version,
          reviewSupport: (request) => {
            try {
              return injected.reviewSupport(request);
            } catch (cause) {
              const failure = supportReviewFailureOf(cause);
              if (failure !== undefined) {
                const key = `${failure.skipped ? 'skipped' : 'failed'}:${failure.category}`;
                const known = failedReviews.get(key);
                if (known === undefined) failedReviews.set(key, { ...failure, count: 1 });
                else known.count += 1;
              }
              throw cause;
            }
          },
        };
  const recordReader = options.recordReader ?? null;
  const recordReaderIdentity: SupportReviewerIdentity | null = recordReader
    ? { name: recordReader.name, version: recordReader.version }
    : null;
  const rederiver = options.rederiver ?? null;
  const rederiverIdentity: SupportReviewerIdentity | null = rederiver
    ? { name: rederiver.name, version: rederiver.version }
    : null;
  const supersededPacketIds = [...new Set(options.supersededPacketIds ?? [])].sort();
  const verifierOptions = {
    typedValueMappings,
    reviewer,
    recordReader,
    rederiver,
    supersededPacketIds,
  };
  const subjects = [...subjectIds]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((subjectId) => verifySubjectClaims(subjectId, support, verifierOptions));

  const counts: ClaimVerificationCounts = {
    subjects: subjects.length,
    verified: 0,
    unsupported: 0,
    contradicted: 0,
    unverifiable: 0,
  };
  for (const subject of subjects) counts[subject.verdict] += 1;

  const limitations: string[] = [];
  if (options.reviewer === undefined) {
    limitations.push(
      recordReader === null
        ? 'No support reviewer was configured: no claim could be verified, only checked for retrieval, quotation, and form.'
        : 'No support reviewer was configured: no document passage could be verified, only checked for retrieval, quotation, and form.',
    );
  }
  if (recordReader !== null) {
    limitations.push(
      `Saved-record reader ${recordReader.name} ${recordReader.version}: a claim with basis saved-record is verified when the value re-derived from its hash-checked lookup record matches. No reviewer judged it, and the record is only as current as its saved copy.`,
    );
  }
  if (rederiver !== null) {
    limitations.push(
      `Derivation re-deriver ${rederiver.name} ${rederiver.version}: a value computed in code is verified when its rule, re-run from inputs confirmed in stored evidence, gives the same value. No reviewer judged it, and its inputs are only as sound as their own claims.`,
    );
  }
  limitations.push(
    recordReader === null
      ? 'Source retrieval and authority validation outside the saved manifest belong to PB-039; claims citing such sources are unverifiable here.'
      : 'Source retrieval and authority validation outside the saved manifest and the saved lookup records belong to PB-039; claims citing such sources are unverifiable here.',
  );
  // Failed calls first, then skipped ones, each by category: a stable order.
  const reviewFailures = [...failedReviews.values()].sort((a, b) =>
    a.skipped !== b.skipped ? (a.skipped ? 1 : -1) : a.category < b.category ? -1 : 1,
  );
  if (reviewFailures.length > 0) limitations.push(describeSupportReviewFailures(reviewFailures));

  const stateSha256 = artifactHash(canonicalJson(state));
  const record = parseClaimVerificationRecord({
    formatVersion: 'claim-verification-1',
    recordVersion: 1,
    verificationId: claimVerificationId({
      taskId: options.taskId,
      stateSha256,
      extractionPath: options.extractionPath,
      ocrPath: options.ocrPath ?? null,
      typedValueMappings,
      reviewer: reviewerIdentity,
      recordReader: recordReaderIdentity,
      rederiver: rederiverIdentity,
      supersededPacketIds,
      verifiedOn: options.verifiedOn,
    }),
    taskId: options.taskId,
    stateSha256,
    extractionPath: options.extractionPath,
    ocrPath: options.ocrPath ?? null,
    typedValueMappings,
    reviewer: reviewerIdentity,
    ...(recordReaderIdentity !== null ? { recordReader: recordReaderIdentity } : {}),
    ...(rederiverIdentity !== null ? { rederiver: rederiverIdentity } : {}),
    ...(supersededPacketIds.length > 0 ? { supersededPacketIds } : {}),
    verifiedOn: options.verifiedOn,
    subjects,
    counts,
    unresolvedSourceIds: [...unresolvedSourceRecords(support, subjects)].sort(),
    limitations,
  });
  const bytes = canonicalJson(record);
  const recordRelativePath = `${CLAIM_VERIFICATION_DIR}/claim-${artifactHash(bytes)}.json`;
  const { path, repeated } = publishArtifactOnce(context.root, recordRelativePath, bytes);
  const assessments = subjects
    .map((subject) => assessmentForSubject(record, subject))
    .filter((assessment): assessment is VerificationAssessment => assessment !== undefined);
  return {
    status: 'completed',
    record,
    recordPath: path,
    recordRelativePath,
    repeated,
    assessments,
    reviewFailures,
  };
}
