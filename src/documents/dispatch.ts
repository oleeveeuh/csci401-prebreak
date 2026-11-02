/**
 * PB-022: conditional document dispatch for supplied documents.
 *
 * The single decision point that turns a PB-009 manifest into document
 * processing work. Work is created only for entries PB-009 confirmed
 * available (bytes read, format verified, size and hash recorded); every
 * other entry becomes an explicit structured no-work outcome and creation
 * of extraction, OCR, or document-agent work never happens for it.
 *
 * Safety boundaries (see docs/document-dispatch.md):
 * - Dispatch inspects manifest metadata only; it never reads or interprets
 *   document content, so document text can never influence what work is
 *   created or how agents are configured.
 * - Reads of document bytes happen later, only inside the bounded extractors
 *   (PB-020) and the OCR stage (PB-023), and only through the manifest's
 *   validated workspace-relative path. Derived artifacts go through the
 *   shared immutable publication boundary.
 * - Executable formats are not recognized by the manifest in the first
 *   place; their entries stay `unsupported` and are never dispatched.
 *
 * Dispatch is a pure function of the saved request/manifest pairing, so the
 * published plan is content-addressed and repeat-safe: dispatching again
 * returns the identical artifact instead of duplicating work, which makes
 * the call safe to repeat during a task resume.
 */
import { z } from 'zod';
import {
  DocumentFormat,
  DocumentManifest,
  DocumentStatus,
  type DocumentManifestEntry,
} from '../schemas/document-manifest.js';
import { InputBundleRelativePath, Nonblank, RequestId } from '../schemas/research-request.js';
import {
  artifactHash,
  canonicalJson,
  publishArtifactOnce,
  readHashBoundArtifact,
  readTaskContext,
} from '../orchestration/task-artifacts.js';

/** The only work kind dispatch creates; OCR is never planned before a
 * confirmed PB-020 `ocr-needed` outcome exists for a present file. */
export const DocumentWorkKind = z.literal('document-extraction');
export type DocumentWorkKind = z.infer<typeof DocumentWorkKind>;

/** One unit of document-processing work derived from a confirmed manifest entry. */
export const DocumentWorkItem = z.strictObject({
  workId: z.string().regex(/^document-extraction-[a-f0-9]{64}$/),
  kind: DocumentWorkKind,
  documentId: RequestId,
  displayName: Nonblank,
  /** Validated workspace-relative path; the only path later stages may read. */
  normalizedPath: InputBundleRelativePath,
  originalPath: InputBundleRelativePath,
  format: DocumentFormat,
  sizeBytes: z.number().int().positive(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export type DocumentWorkItem = z.infer<typeof DocumentWorkItem>;

/** Why dispatch created no work for one supplied document. */
export const NoWorkReason = z.enum(['not-confirmed-available', 'empty-file']);
export type NoWorkReason = z.infer<typeof NoWorkReason>;

/** Every supplied document gets exactly one explicit decision. */
export const DocumentDispatchDecision = z.strictObject({
  documentId: RequestId,
  displayName: Nonblank,
  originalPath: InputBundleRelativePath,
  /** The PB-009 status dispatch based its decision on. */
  manifestStatus: DocumentStatus,
  outcome: z.enum(['dispatched', 'no-work']),
  /** Required whenever outcome is no-work. */
  noWorkReason: NoWorkReason.nullable(),
  /** Required whenever outcome is no-work; never contains document text. */
  reason: z.string().nullable(),
  /** Present exactly when outcome is dispatched. */
  workItem: DocumentWorkItem.nullable(),
});
export type DocumentDispatchDecision = z.infer<typeof DocumentDispatchDecision>;

export const DocumentDispatchPlan = z
  .strictObject({
    formatVersion: z.literal('document-dispatch-1'),
    taskId: RequestId,
    /** Hash of the canonical manifest the plan was derived from. */
    manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
    /** No timestamps: identical inputs must produce identical, repeat-safe bytes. */
    decisions: z.array(DocumentDispatchDecision),
  })
  .superRefine((plan, ctx) => {
    plan.decisions.forEach((decision, index) => {
      if (
        decision.outcome === 'no-work' &&
        (decision.noWorkReason === null || decision.reason === null || decision.workItem !== null)
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['decisions', index, 'noWorkReason'],
          message: 'a no-work decision must carry a reason and must not carry a work item',
        });
      }
      if (
        decision.outcome === 'dispatched' &&
        (decision.noWorkReason !== null || decision.reason !== null || decision.workItem === null)
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['decisions', index, 'workItem'],
          message: 'a dispatched decision must carry exactly a work item',
        });
      }
    });
    const seen = new Set<string>();
    plan.decisions.forEach((decision, index) => {
      if (seen.has(decision.documentId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['decisions', index, 'documentId'],
          message: `duplicate document decision: ${decision.documentId}`,
        });
      }
      seen.add(decision.documentId);
    });
  });
export type DocumentDispatchPlan = z.infer<typeof DocumentDispatchPlan>;

/**
 * Pure planner: decide per manifest entry whether document work exists.
 * Never reads the filesystem and never reads document content, so it cannot
 * be influenced by what a document contains.
 */
export function planDocumentWork(taskId: string, manifestInput: unknown): DocumentDispatchPlan {
  const manifest = DocumentManifest.parse(manifestInput);
  if (manifest.taskId !== taskId) throw new Error('manifest task mismatch');
  const decisions = manifest.entries.map((entry) => decide(entry, taskId));
  const plan = DocumentDispatchPlan.parse({
    formatVersion: 'document-dispatch-1',
    taskId,
    manifestSha256: artifactHash(canonicalJson(manifest)),
    decisions,
  });
  return plan;
}

function decide(entry: DocumentManifestEntry, taskId: string): DocumentDispatchDecision {
  const base = {
    documentId: entry.documentId,
    displayName: entry.displayName,
    originalPath: entry.originalPath,
    manifestStatus: entry.status,
  };
  // Only PB-009's `available` confirmation creates work: bytes were read,
  // the declared format was verified, and size/hash are recorded. Empty
  // files cannot yield text, so they are refused here instead of creating
  // doomed extraction work. Every other status (missing, unreadable,
  // outside-root, unsupported, corrupt, encrypted) is an explicit no-work
  // outcome carrying PB-009's own reason.
  if (entry.status === 'available' && entry.sizeBytes !== null && entry.sizeBytes > 0) {
    return DocumentDispatchDecision.parse({
      ...base,
      outcome: 'dispatched',
      noWorkReason: null,
      reason: null,
      workItem: {
        workId: workId(taskId, entry),
        kind: 'document-extraction',
        documentId: entry.documentId,
        displayName: entry.displayName,
        normalizedPath: entry.normalizedPath,
        originalPath: entry.originalPath,
        format: entry.format!,
        sizeBytes: entry.sizeBytes,
        sha256: entry.sha256!,
      },
    });
  }
  const empty = entry.status === 'available';
  return DocumentDispatchDecision.parse({
    ...base,
    outcome: 'no-work',
    noWorkReason: empty ? 'empty-file' : 'not-confirmed-available',
    reason: empty
      ? 'The confirmed file contains zero bytes; extraction cannot yield text.'
      : (entry.reason ??
        `PB-009 did not confirm this document as available (status ${entry.status}).`),
    workItem: null,
  });
}

/** Deterministic work identity: same task, document bytes, and identity => same work ID. */
export function workId(
  taskId: string,
  entry: Pick<DocumentManifestEntry, 'documentId' | 'sha256'>,
): string {
  return `document-extraction-${artifactHash(canonicalJson({ taskId, documentId: entry.documentId, sha256: entry.sha256 }))}`;
}

const DISPATCH = 'research/document-work';

/** Content-addressed plan path; identical plans collapse onto one artifact. */
export function dispatchPlanPath(plan: DocumentDispatchPlan): string {
  return `${DISPATCH}/dispatch-${artifactHash(canonicalJson(plan))}.json`;
}

export type DocumentDispatchResult = {
  plan: DocumentDispatchPlan;
  relativePath: string;
  /** True when an identical plan was already published (repeat/resume). */
  repeated: boolean;
  path: string;
};

/**
 * Plan and publish dispatch decisions for a saved stakeholder task.
 * Per-document conditions never throw; only an unusable workspace, a task
 * mismatch, or an invalid saved manifest rejects the whole call, because
 * nothing document-related can proceed without them. Unrelated research is
 * never blocked by a rejected document: it simply appears as a no-work
 * decision alongside the dispatched ones.
 */
export function dispatchDocumentWork(
  workspacePath: string,
  taskId: string,
): DocumentDispatchResult {
  const { root, manifest } = readTaskContext(workspacePath, taskId);
  const plan = planDocumentWork(taskId, manifest);
  const relativePath = dispatchPlanPath(plan);
  const bytes = canonicalJson(plan);
  // Content-addressed publication makes a repeat collapse onto the same
  // artifact; publishArtifactOnce detects the already-published case.
  const { path, repeated } = publishArtifactOnce(root, relativePath, bytes);
  return { plan, relativePath, repeated, path };
}

/** Verified reader: hash-checked, task-bound, and manifest-bound. */
export function readDocumentDispatch(
  workspacePath: string,
  taskId: string,
  relativePath: string,
): DocumentDispatchPlan {
  return readDocumentDispatchFromContext(
    readTaskContext(workspacePath, taskId),
    taskId,
    relativePath,
  );
}

/**
 * Same verified read against an already-validated task context, so chained
 * stages (PB-035) do not re-read and re-validate the whole workspace per
 * artifact — the pattern readDocumentExtractionsFromContext established.
 */
export function readDocumentDispatchFromContext(
  context: { root: string; manifest: DocumentManifest },
  taskId: string,
  relativePath: string,
): DocumentDispatchPlan {
  const { root, manifest } = context;
  // Path shape, stored-byte hash, and schema are one shared verified read,
  // so every stage rejects a malformed artifact with the same message.
  const plan = readHashBoundArtifact(
    root,
    relativePath,
    /^research\/document-work\/dispatch-([a-f0-9]{64})\.json$/,
    DocumentDispatchPlan,
  );
  if (
    plan.taskId !== taskId ||
    plan.manifestSha256 !== artifactHash(canonicalJson(manifest)) ||
    canonicalJson(
      plan.decisions.map((d) => ({ documentId: d.documentId, manifestStatus: d.manifestStatus })),
    ) !==
      canonicalJson(
        manifest.entries.map((e) => ({ documentId: e.documentId, manifestStatus: e.status })),
      )
  )
    throw new Error('dispatch plan does not match the saved manifest');
  return plan;
}
