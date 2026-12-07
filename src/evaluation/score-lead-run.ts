/**
 * PB-075: score a Lead research run (`lead:run`) the way an evaluation run is
 * scored, so the agent-driven research run can be compared with the two paid
 * evaluation runs. Read-only and offline.
 *
 * A Lead run writes no evaluation run record. Its receipt
 * (`research/lead-receipt.json`, or a follow-up pass's
 * `research/lead-follow-up-receipt-<n>.json`) names the saved result and the
 * last verification record, and `scoreSavedRun` scores those unchanged, so the
 * scorecard has the same scores and columns as an evaluation run's. What a
 * Lead run adds is where each answer's source came from: fetched by an agent
 * during the run, or supplied by hand.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { scoreSavedRun, type RunScorecard } from './score-run.js';
import { RunReference, type DisagreementClassification } from '../schemas/run-scoring.js';
import { LEAD_RECEIPT_FILE } from '../orchestration/lead-run.js';
import { readCapturedManifest } from '../orchestration/source-capture.js';
import { readRefusedFetches } from '../orchestration/fetch-refusals.js';
import type { CapturedSourceRecord } from '../schemas/source-capture.js';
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
  /** A document a person supplied: with the request, or (PB-076) a copy
   * saved in a browser after the site refused the run's own fetch. */
  | 'supplied-by-hand'
  /** The request itself, such as the APN it names. */
  | 'request'
  /** Cited, but not a document of this workspace: no saved bytes back it. */
  | 'not-a-saved-document';

/** When a supplied document was handed in. */
export type SuppliedWhen =
  /** With the request, before the run (the intake document manifest, or a
   * capture whose `supplied` record says it came with the request). */
  | 'with-the-request'
  /** After the run's own fetch of the same URL was refused (PB-076): the
   * refused-fetch record names the URL. */
  | 'after-a-refused-fetch'
  /** Supplied by hand during the run, with no recorded refusal of its URL
   * and no record saying it came with the request. */
  | 'not-recorded';

export interface SourceOriginEntry {
  sourceId: string;
  origin: SourceOrigin;
  /** The URL fetched, the supplied document's name, or the citation. */
  name: string;
  /** For `supplied-by-hand`: when it was handed in. */
  supplied?: {
    when: SuppliedWhen;
    /** Who supplied it, as the capture records it; absent for an intake
     * document, whose manifest records no person. */
    by?: string;
    /** The original URL a hand-saved copy stands for. */
    url?: string;
  };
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
  /** Which pass's result is scored: 0 for the main run (`lead:run`), n for
   * follow-up pass n (`lead:follow-up`). The latest pass that saved one. */
  pass: number;
  /** Workspace-relative path of the receipt that names the scored result. */
  receiptPath: string;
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

const FOLLOW_UP_RECEIPT = /^lead-follow-up-receipt-([1-9]\d*)\.json$/;

/** "the main run" or "follow-up pass <n>". */
export function describePass(pass: number): string {
  return pass === 0 ? 'the main run' : `follow-up pass ${pass}`;
}

interface PassReceipt {
  pass: number;
  path: string;
  receipt: z.infer<typeof LeadReceipt>;
}

/** Every receipt in the workspace, latest pass first: the follow-up
 * passes' by number, then the main run's. */
function passReceipts(workspace: string): PassReceipt[] {
  const found: { pass: number; path: string }[] = [];
  if (existsSync(join(workspace, LEAD_RECEIPT_FILE)))
    found.push({ pass: 0, path: LEAD_RECEIPT_FILE });
  const research = join(workspace, 'research');
  if (existsSync(research))
    for (const name of readdirSync(research)) {
      const n = FOLLOW_UP_RECEIPT.exec(name)?.[1];
      if (n !== undefined) found.push({ pass: Number(n), path: `research/${name}` });
    }
  return found
    .sort((a, b) => b.pass - a.pass)
    .map(({ pass, path }) => {
      try {
        const receipt = LeadReceipt.parse(JSON.parse(readFileSync(join(workspace, path), 'utf8')));
        return { pass, path, receipt };
      } catch (error) {
        throw new LeadRunNotScorable(`${path} cannot be read: ${String(error)}`);
      }
    });
}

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

const WITH_THE_REQUEST = /\bwith the request\b/i;

/**
 * A capture entry a person supplied (its `supplied` record is present):
 * named by its display name and who supplied it. It came with the request
 * when its `supplied` record says so; after a refused fetch when the
 * refused-fetch record names its URL; otherwise the record does not say.
 */
function suppliedCapture(
  sourceId: string,
  entry: CapturedSourceRecord,
  supplied: NonNullable<CapturedSourceRecord['supplied']>,
  refusedUrls: ReadonlySet<string>,
): SourceOriginEntry {
  // `how` is one literal today; a request document registered as a capture
  // may say "supplied with the request" in `how` or `by`, so read both as text.
  const how: string = supplied.how;
  const when: SuppliedWhen =
    WITH_THE_REQUEST.test(how) || WITH_THE_REQUEST.test(supplied.by)
      ? 'with-the-request'
      : refusedUrls.has(entry.url) || refusedUrls.has(entry.finalUrl)
        ? 'after-a-refused-fetch'
        : 'not-recorded';
  return {
    sourceId,
    origin: 'supplied-by-hand',
    name: entry.displayName,
    supplied: { when, by: supplied.by, url: entry.url },
  };
}

/**
 * Where each cited source came from, by the workspace's own records: the
 * run-time capture manifest for fetched sources and for copies a person
 * supplied (an entry with a `supplied` record, PB-076), and the intake
 * document manifest for documents supplied with the request. A document
 * reference matches only when both its ID and its SHA-256 do.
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
  const refusedUrls = new Set(
    readRefusedFetches(workspacePath, taskId).entries.map((entry) => entry.url),
  );
  const origins = new Map<string, SourceOriginEntry>();
  for (const source of sources) {
    const ref = DOCUMENT_REF.exec(source.citation.trim());
    const fetched = ref ? captured.get(ref[1]!) : undefined;
    const handed = ref ? supplied.get(ref[1]!) : undefined;
    let entry: SourceOriginEntry;
    if (fetched !== undefined && fetched.sha256 === ref![2]) {
      entry =
        fetched.supplied === undefined
          ? { sourceId: source.sourceId, origin: 'fetched-by-agent', name: fetched.finalUrl }
          : suppliedCapture(source.sourceId, fetched, fetched.supplied, refusedUrls);
    } else if (handed !== undefined && handed.sha256 === ref![2]) {
      entry = {
        sourceId: source.sourceId,
        origin: 'supplied-by-hand',
        name: handed.displayName,
        supplied: { when: 'with-the-request' },
      };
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
  const receipts = passReceipts(workspace);
  if (receipts.length === 0) {
    throw new LeadRunNotScorable(
      `${workspace} has no ${LEAD_RECEIPT_FILE}: it is not a Lead run workspace, or the run exited without a receipt`,
    );
  }
  // The latest pass that saved a result: a follow-up pass's result covers
  // the whole request, so it replaces the main run's.
  const scored = receipts.find((entry) => entry.receipt.researchResultPath !== undefined);
  if (scored === undefined) {
    const { receipt, pass } = receipts[0]!;
    const why =
      receipt.error ??
      receipt.compilationLimitations?.at(-1) ??
      receipt.stopReason ??
      'the receipt names no research result';
    const which = pass === 0 ? 'the Lead run' : `the Lead run's ${describePass(pass)}`;
    throw new LeadRunNotScorable(
      `${which} (outcome ${receipt.outcome}) saved no research result, so there is nothing to score: ${why}`,
    );
  }
  const receipt = scored.receipt as z.infer<typeof LeadReceipt> & { researchResultPath: string };

  const limitations: string[] = [];
  for (const later of receipts.filter((entry) => entry.pass > scored.pass))
    limitations.push(
      `${describePass(later.pass)} (outcome ${later.receipt.outcome}) saved no research result, so this scores the result of ${describePass(scored.pass)}.`,
    );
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
    pass: scored.pass,
    receiptPath: scored.path,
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

function originLabel(source: SourceOriginEntry): string {
  const label = ORIGIN_LABEL[source.origin];
  if (source.supplied === undefined) return label;
  const by = source.supplied.by !== undefined ? ` by ${source.supplied.by}` : '';
  if (source.supplied.when === 'with-the-request') return `${label}${by}, with the request`;
  if (source.supplied.when === 'after-a-refused-fetch')
    return `${label}${by}, after a refused fetch`;
  return `${label}${by}`;
}

/** One row per answered field: where each of its cited sources came from. */
export function renderSourceOrigins(origins: readonly AnsweredFieldOrigin[]): string {
  if (origins.length === 0) return 'No field was answered with a value.\n';
  const cell = (text: string) => text.replace(/\|/g, '\\|');
  const lines = [
    '| Field | Source came from | Source |',
    '| --- | --- | --- |',
    ...origins.map((field) => {
      const kinds = [...new Set(field.sources.map(originLabel))].map(cell);
      const names = field.sources
        .map((source) =>
          cell(
            source.supplied?.url !== undefined
              ? `${source.name} (copy of ${source.supplied.url})`
              : source.name,
          ),
        )
        .join('; ');
      return `| \`${field.fieldId}\` | ${kinds.join(', ') || 'no source cited'} | ${names} |`;
    }),
  ];
  return `${lines.join('\n')}\n`;
}
