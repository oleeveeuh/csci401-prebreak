/**
 * PB-075: score a Lead research run (`lead:run`) the way an evaluation run is
 * scored, so the agent-driven research run can be compared with the two paid
 * evaluation runs. Read-only and offline.
 *
 * A Lead run writes no evaluation run record. Its receipt
 * (`research/lead-receipt.json`) names the saved result and the last
 * verification record, and `scoreSavedRun` scores those unchanged, so the
 * scorecard has the same scores and columns as an evaluation run's. What a
 * Lead run adds is where each answer's source came from: fetched by an agent
 * during the run, or supplied by hand.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { scoreSavedRun, type RunScorecard } from './score-run.js';
import { RunReference, type DisagreementClassification } from '../schemas/run-scoring.js';
import { LEAD_RECEIPT_FILE } from '../orchestration/lead-run.js';
import { readCapturedManifest } from '../orchestration/source-capture.js';
import { readTaskContext } from '../orchestration/task-artifacts.js';
import { readEvidenceStore } from '../evidence/store.js';
import type { SourceRecord } from '../schemas/evidence.js';

/** A Lead workspace that cannot be scored: no receipt, or no saved result. */
export class LeadRunNotScorable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LeadRunNotScorable';
  }
}

export type SourceOrigin =
  /** Captured by a research tool during the run (PB-064's run-time manifest). */
  | 'fetched-by-agent'
  /** A document supplied with the request, before the run. */
  | 'supplied-by-hand'
  /** The request itself, such as the APN it names. */
  | 'request'
  /** Cited, but not a document of this workspace: no saved bytes back it. */
  | 'not-a-saved-document';

export interface SourceOriginEntry {
  sourceId: string;
  origin: SourceOrigin;
  /** The URL fetched, the supplied document's name, or the citation. */
  name: string;
}

export interface AnsweredFieldOrigin {
  fieldId: string;
  status: string;
  sources: SourceOriginEntry[];
}

export interface LeadRunScore {
  taskId: string;
  apn: string | null;
  outcome: string;
  stopReason: string | null;
  finalVerificationReviewed: boolean;
  resultPath: string;
  verificationPath: string | null;
  reference: { sha256: string; caseId: string; fictional: boolean } | null;
  scorecard: RunScorecard;
  /** One entry per field the result answers with a value, in scorecard order. */
  origins: AnsweredFieldOrigin[];
  /** What a reader must know before quoting these numbers. */
  limitations: string[];
}

export interface ScoreLeadRunOptions {
  /** The RunReference file. Omit to score without accuracy. */
  referencePath?: string;
  classifications?: DisagreementClassification[];
  numberTolerance?: number;
}

const LeadReceipt = z.looseObject({
  taskId: z.string().min(1),
  outcome: z.string().min(1),
  stopReason: z.string().optional(),
  error: z.string().optional(),
  finalVerificationReviewed: z.boolean().optional(),
  compilationLimitations: z.array(z.string()).optional(),
  researchResultPath: z.string().min(1).optional(),
  verificationPath: z.string().min(1).optional(),
});

const VALUE_STATUSES = new Set(['evidenced', 'derived', 'conflicting']);
const DOCUMENT_REF = /^document:([^;]+);sha256:([a-f0-9]{64})$/;
const REQUEST_CITATION = 'inputs/research-request.json';

function emptyReference(): RunReference {
  return RunReference.parse({
    formatVersion: 'run-reference-1',
    caseId: 'lead-run',
    description: 'No reference entries: scored for gate, coverage, citations, and support only.',
    referenceAsOf: '1970-01-01',
    fictional: false,
    entries: [],
  });
}

/**
 * Where each cited source came from, by the workspace's own records: the
 * run-time capture manifest for fetched sources and the intake document
 * manifest for documents supplied with the request. A document reference
 * matches only when both its ID and its SHA-256 do.
 */
export function sourceOrigins(
  workspacePath: string,
  taskId: string,
  sources: readonly SourceRecord[],
): Map<string, SourceOriginEntry> {
  const captured = new Map(
    readCapturedManifest(workspacePath, taskId).entries.map((entry) => [entry.documentId, entry]),
  );
  const supplied = new Map(
    readTaskContext(workspacePath, taskId).manifest.entries.map((entry) => [
      entry.documentId,
      entry,
    ]),
  );
  const origins = new Map<string, SourceOriginEntry>();
  for (const source of sources) {
    const ref = DOCUMENT_REF.exec(source.citation.trim());
    const fetched = ref ? captured.get(ref[1]!) : undefined;
    const handed = ref ? supplied.get(ref[1]!) : undefined;
    let entry: SourceOriginEntry;
    if (fetched !== undefined && fetched.sha256 === ref![2] && fetched.supplied !== undefined) {
      // A captured copy the run did not fetch: supplied with the request
      // (registered when the Lead run was prepared) or supplied by hand.
      entry = { sourceId: source.sourceId, origin: 'supplied-by-hand', name: fetched.displayName };
    } else if (fetched !== undefined && fetched.sha256 === ref![2]) {
      entry = { sourceId: source.sourceId, origin: 'fetched-by-agent', name: fetched.finalUrl };
    } else if (handed !== undefined && handed.sha256 === ref![2]) {
      entry = { sourceId: source.sourceId, origin: 'supplied-by-hand', name: handed.displayName };
    } else if (source.citation.startsWith(REQUEST_CITATION)) {
      entry = { sourceId: source.sourceId, origin: 'request', name: REQUEST_CITATION };
    } else {
      entry = {
        sourceId: source.sourceId,
        origin: 'not-a-saved-document',
        name: source.url ?? source.citation,
      };
    }
    origins.set(source.sourceId, entry);
  }
  return origins;
}

/** Score the research result a Lead run saved in its workspace. */
export function scoreLeadRun(
  workspaceInput: string,
  options: ScoreLeadRunOptions = {},
): LeadRunScore {
  const workspace = resolve(workspaceInput);
  if (!existsSync(workspace)) throw new LeadRunNotScorable(`${workspace} does not exist`);
  const receiptPath = join(workspace, LEAD_RECEIPT_FILE);
  if (!existsSync(receiptPath)) {
    throw new LeadRunNotScorable(
      `${workspace} has no ${LEAD_RECEIPT_FILE}: it is not a Lead run workspace, or the run exited without a receipt`,
    );
  }
  let receipt: z.infer<typeof LeadReceipt>;
  try {
    receipt = LeadReceipt.parse(JSON.parse(readFileSync(receiptPath, 'utf8')));
  } catch (error) {
    throw new LeadRunNotScorable(`${LEAD_RECEIPT_FILE} cannot be read: ${String(error)}`);
  }
  if (receipt.researchResultPath === undefined) {
    const why =
      receipt.error ??
      receipt.compilationLimitations?.at(-1) ??
      receipt.stopReason ??
      'the receipt names no research result';
    throw new LeadRunNotScorable(
      `the Lead run (outcome ${receipt.outcome}) saved no research result, so there is nothing to score: ${why}`,
    );
  }

  const limitations: string[] = [];
  let reference: RunReference | null = null;
  let referenceInfo: LeadRunScore['reference'] = null;
  if (options.referencePath !== undefined) {
    const bytes = readFileSync(resolve(options.referencePath));
    reference = RunReference.parse(JSON.parse(bytes.toString('utf8')));
    referenceInfo = {
      sha256: createHash('sha256').update(bytes).digest('hex'),
      caseId: reference.caseId,
      fictional: reference.fictional,
    };
    limitations.push(
      `A Lead run records no case or reference, so nothing in the workspace binds this reference (case ${reference.caseId}) to it; check that the request's subject is the one the reference describes.`,
    );
    if (reference.fictional)
      limitations.push('The reference is fictional; these scores test the scorer, not the engine.');
  } else {
    limitations.push('No reference was supplied, so accuracy is not scored.');
  }
  if (receipt.outcome !== 'finished')
    limitations.push(
      `The run ended ${receipt.outcome}${receipt.stopReason ? ` (${receipt.stopReason})` : ''}; fields it did not reach stay remaining.`,
    );
  if (receipt.verificationPath === undefined)
    limitations.push('The run saved no verification record, so support is not checked.');
  else if (receipt.finalVerificationReviewed !== true)
    limitations.push(
      'The last verification ran without the support reviewer, so no document passage is verified.',
    );
  for (const note of receipt.compilationLimitations ?? [])
    limitations.push(`Left out of the result: ${note}`);

  const scorecard = scoreSavedRun(workspace, receipt.taskId, {
    resultPath: receipt.researchResultPath,
    reference: reference ?? emptyReference(),
    ...(receipt.verificationPath !== undefined
      ? { verificationPath: receipt.verificationPath }
      : {}),
    ...(options.classifications ? { classifications: options.classifications } : {}),
    ...(options.numberTolerance !== undefined ? { numberTolerance: options.numberTolerance } : {}),
  });

  const state = readEvidenceStore(workspace, receipt.taskId);
  const bySource = sourceOrigins(workspace, receipt.taskId, state.sources);
  const origins: AnsweredFieldOrigin[] = (scorecard.fields ?? [])
    .filter((field) => VALUE_STATUSES.has(field.engine.status))
    .map((field) => ({
      fieldId: field.fieldId,
      status: field.engine.status,
      sources: field.engine.sourceIds.map(
        (sourceId) =>
          bySource.get(sourceId) ?? {
            sourceId,
            origin: 'not-a-saved-document' as const,
            name: '(not in the evidence store)',
          },
      ),
    }));

  return {
    taskId: receipt.taskId,
    apn: readTaskContext(workspace, receipt.taskId).request.subject.apn ?? null,
    outcome: receipt.outcome,
    stopReason: receipt.stopReason ?? null,
    finalVerificationReviewed: receipt.finalVerificationReviewed === true,
    resultPath: receipt.researchResultPath,
    verificationPath: receipt.verificationPath ?? null,
    reference: referenceInfo,
    scorecard,
    origins,
    limitations,
  };
}

const ORIGIN_LABEL: Record<SourceOrigin, string> = {
  'fetched-by-agent': 'fetched by an agent',
  'supplied-by-hand': 'supplied by hand',
  request: 'the request',
  'not-a-saved-document': 'not a saved document',
};

/** One row per answered field: where each of its cited sources came from. */
export function renderSourceOrigins(origins: readonly AnsweredFieldOrigin[]): string {
  if (origins.length === 0) return 'No field was answered with a value.\n';
  const cell = (text: string) => text.replace(/\|/g, '\\|');
  const lines = [
    '| Field | Source came from | Source |',
    '| --- | --- | --- |',
    ...origins.map((field) => {
      const kinds = [...new Set(field.sources.map((source) => ORIGIN_LABEL[source.origin]))];
      const names = field.sources.map((source) => cell(source.name)).join('; ');
      return `| \`${field.fieldId}\` | ${kinds.join(', ') || 'no source cited'} | ${names} |`;
    }),
  ];
  return `${lines.join('\n')}\n`;
}
