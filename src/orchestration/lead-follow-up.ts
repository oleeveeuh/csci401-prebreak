/**
 * PB-076: the follow-up pass — researches only the fields waiting on a
 * hand-supplied document, under its own authorization.
 *
 * A main run that hit a source refusing automated download ends with those
 * fields waiting (completed `requires-document`, or remaining at a stop)
 * and every refusal in `research/refused-fetches.json`. A person saves the
 * refused document in a browser, adds it with the supply command
 * (`addSuppliedSource`), and runs this pass:
 *
 * - the waiting fields are selected from the refused-fetch record
 *   intersected with coverage (unfinished, or completed as
 *   `requires-document`) — never a field the run answered another way;
 * - those fields are reopened to pending (the explicit reopen PB-018's
 *   rule allows), their plan steps replanned, and the captured documents —
 *   including every hand-supplied one — added to the plan's readable list;
 * - the plan's budget totals and the run ledger are reset to zero: the
 *   follow-up authorization pays for THIS pass, not the spent main run
 *   (whose receipt stays on disk);
 * - a numbered follow-up attempt marker is written (the main drive's
 *   attempt marker is untouched and still refuses a second main drive);
 * - each launch's task text carries how to cite the hand-supplied
 *   documents (the same source record and locator prefix a fetched page's
 *   `captured.cite` carries), so the specialist can read the copy and cite
 *   it exactly as verification confirms;
 * - everything else — the ONE budget from the new authorization, the
 *   review holdback, refusal recording, verification, the result — is the
 *   Lead command's own wiring (src/orchestration/lead-command.ts), driven
 *   through `driveLeadRun`.
 */
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  writeSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { Buffer } from 'node:buffer';
import { LeadPlan } from '../schemas/workspace-lead.js';
import {
  REFUSED_FETCHES_PATH,
  waitingOnDocumentFields,
  type WaitingOnDocument,
} from '../schemas/refused-fetch.js';
import type { CapturedSourceRecord } from '../schemas/source-capture.js';
import { readCapturedManifest, captureCitation } from './source-capture.js';
import { LeadRunError } from './lead-run.js';
import { readFieldCoverage } from './field-coverage.js';
import { readLeadPlan, saveLeadPlan } from './lead-plan.js';
import { readRefusedFetches } from './fetch-refusals.js';
import { reopenFields } from './field-coverage.js';
import { saveLeadRunLedger } from './lead-run-budget.js';
import {
  closeLeadRun,
  leadReceipt,
  prepareLeadRun,
  type LeadRunEnd,
  type LeadRunOptions,
  type PreparedLeadRun,
} from './lead-command.js';

/** The waiting fields in a workspace: refused fetches that wait on a
 * document, for fields that are unfinished or ended `requires-document`.
 * A field the run answered another way is not waiting, whatever its
 * refusals. */
export function waitingOnDocumentFieldsIn(workspacePath: string): WaitingOnDocument[] {
  const root = resolve(workspacePath);
  if (!existsSync(join(root, REFUSED_FETCHES_PATH))) return [];
  const coveragePath = join(root, 'coverage/field-coverage.json');
  if (!existsSync(coveragePath)) return [];
  const coverage = readFieldCoverage(root);
  const entries = readRefusedFetches(root, coverage.taskId).entries;
  return waitingOnDocumentFields(entries).filter((waiting) => {
    const covered = coverage.records.find((candidate) => candidate.fieldId === waiting.fieldId);
    return (
      covered !== undefined &&
      (covered.state !== 'completed' || covered.findingStatus === 'requires-document')
    );
  });
}

/** The numbered follow-up attempt marker: `research/lead-follow-up-attempt-<n>.json`,
 * exclusive create + fsync, so a pass is never silently reused. */
export function writeFollowUpAttemptMarker(
  workspacePath: string,
  marker: {
    pass: number;
    taskId: string;
    authorizationSha256: string;
    startedAt: string;
    waitingFieldIds: string[];
  },
): string {
  const dir = join(resolve(workspacePath), 'research');
  const target = join(dir, `lead-follow-up-attempt-${marker.pass}.json`);
  mkdirSync(dir, { recursive: true });
  const bytes = `${JSON.stringify(marker, null, 2)}\n`;
  const fd = openSync(target, 'wx');
  try {
    writeSync(fd, Buffer.from(bytes, 'utf8'));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return `research/lead-follow-up-attempt-${marker.pass}.json`;
}

/** The end-of-pass receipt: `research/lead-follow-up-receipt-<pass>.json`. */
export function writeFollowUpReceipt(
  workspacePath: string,
  receipt: Record<string, unknown>,
  pass: number,
): string {
  const target = join(resolve(workspacePath), 'research', `lead-follow-up-receipt-${pass}.json`);
  const bytes = `${JSON.stringify(receipt, null, 2)}\n`;
  const fd = openSync(target, 'wx');
  try {
    writeSync(fd, Buffer.from(bytes, 'utf8'));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return `research/lead-follow-up-receipt-${pass}.json`;
}

/** How one hand-supplied document is cited: everything the specialist and
 * the packet need, the same shape a fetched page's `captured.cite` has. */
export interface SuppliedSourceBrief {
  documentId: string;
  displayName: string;
  url: string;
  storedPath: string;
  suppliedBy: string;
  suppliedAt: string;
  source: Record<string, unknown>;
  locatorPrefix: string;
  locatorForm: string;
}

/** The workspace's hand-supplied documents, with their citation blocks. */
export function suppliedSourceBriefs(workspacePath: string, taskId: string): SuppliedSourceBrief[] {
  const entries: CapturedSourceRecord[] = readCapturedManifest(
    resolve(workspacePath),
    taskId,
  ).entries.filter((entry) => entry.supplied !== undefined);
  return entries.map((entry) => {
    const cite = captureCitation(entry, taskId);
    return {
      documentId: entry.documentId,
      displayName: entry.displayName,
      url: entry.finalUrl,
      storedPath: entry.storedPath,
      suppliedBy: entry.supplied!.by,
      suppliedAt: entry.supplied!.at,
      source: cite.source as Record<string, unknown>,
      locatorPrefix: cite.locatorPrefix as string,
      locatorForm: cite.locatorForm as string,
    };
  });
}

/** The task-text section that teaches a specialist to read and cite the
 * hand-supplied documents. One `supplied-source:` line per document, JSON,
 * so a reply can be scripted against it. */
export function suppliedSourceTaskSection(briefs: readonly SuppliedSourceBrief[]): string {
  if (briefs.length === 0) return '';
  return [
    '',
    'Documents a person supplied by hand are saved in this workspace for the fields waiting on them; read one with `read` at its storedPath. To cite one: copy its "source" object into the packet\'s sources unchanged; supportingLocator is locatorPrefix followed by locatorForm ("line:<n>", or "page:<n>" for a PDF), and supportingPassage is words copied exactly from that line or page. Never cite a document you did not read.',
    ...briefs.map((brief) => `supplied-source: ${JSON.stringify(brief)}`),
  ].join('\n');
}

const ZERO_TOTALS = {
  researchRounds: 0,
  inputTokens: 0,
  outputTokens: 0,
  toolCalls: 0,
  elapsedMs: 0,
  estimatedCostUsd: 0,
};

export interface FollowUpOptions extends LeadRunOptions {
  /** The sha256 of the follow-up authorization file's bytes, bound into
   * the pass's attempt marker (the caller read the file to parse it). */
  authorizationSha256: string;
}

export interface PreparedFollowUp {
  prepared: PreparedLeadRun;
  /** Which pass this is (1, 2, …), from the attempt marker's number. */
  pass: number;
  /** The fields this pass researches, with their refused URLs. */
  waiting: WaitingOnDocument[];
  /** Workspace-relative path of the pass's attempt marker. */
  markerPath: string;
}

/**
 * Prepare the follow-up pass: select the waiting fields, reopen them,
 * replan the Lead's plan around them, reset the pass's budget, and build
 * the run exactly as `prepareLeadRun` does — the pass's own authorization,
 * the same wiring, plus the hand-supplied citation decorator. No request
 * is sent. Throws LeadRunError('workspace') when nothing is waiting or no
 * Lead plan exists; configuration errors come from `prepareLeadRun`.
 */
/** The pass's receipt: the run receipt, plus which waiting fields the pass
 * researched and the URLs they waited on. */
export function leadFollowUpReceipt(
  prepared: PreparedLeadRun,
  end: LeadRunEnd,
  finishedAt: string,
  followUp: { pass: number; waiting: WaitingOnDocument[] },
): Record<string, unknown> {
  return {
    ...leadReceipt(prepared, end, finishedAt),
    followUp: {
      pass: followUp.pass,
      researchedFieldIds: followUp.waiting.map((waiting) => waiting.fieldId),
      waitedOnUrls: Object.fromEntries(
        followUp.waiting.map((waiting) => [waiting.fieldId, waiting.urls]),
      ),
    },
  };
}

export async function prepareLeadFollowUp(options: FollowUpOptions): Promise<PreparedFollowUp> {
  const workspacePath = resolve(options.workspacePath);
  const waiting = waitingOnDocumentFieldsIn(workspacePath);
  if (waiting.length === 0) {
    throw new LeadRunError(
      'no field is waiting on a hand-supplied document; nothing was run',
      'workspace',
    );
  }
  const prepared = await prepareLeadRun(options);
  try {
    const waitingIds = waiting.map((entry) => entry.fieldId);
    const savedPlan = readLeadPlan(workspacePath);
    if (savedPlan === undefined) {
      throw new LeadRunError(
        'no Lead plan exists in this workspace; a follow-up pass continues a Lead run, so run it first',
        'workspace',
      );
    }
    // The waiting fields are final in the saved coverage (remaining, or
    // completed requires-document); the explicit reopen makes them pending
    // for this pass, and nothing else changes.
    reopenFields(workspacePath, waitingIds);
    const briefs = suppliedSourceBriefs(workspacePath, prepared.taskId);
    const captured = readCapturedManifest(workspacePath, prepared.taskId).entries.map(
      (entry) => entry.documentId,
    );
    const at = (options.now ?? (() => new Date()))().toISOString();
    const revision = savedPlan.revision + 1;
    const plan = LeadPlan.parse({
      ...savedPlan,
      limits: prepared.budgetLimits,
      // Tokens, tool calls, elapsed, and cost restart at zero (the pass's
      // own authorization pays for them), but the ROUND count carries: the
      // step's due check is `attempts < round`, and resetting rounds would
      // desync the plan's round from the budget controller's.
      budget: { totals: { ...ZERO_TOTALS, researchRounds: savedPlan.round } },
      revision,
      availableDocumentIds: [...new Set([...savedPlan.availableDocumentIds, ...captured])],
      steps: savedPlan.steps.map((step) =>
        waitingIds.includes(step.fieldId)
          ? {
              ...step,
              // The attempt number keeps rising: each saved attempt's packet
              // file is exclusive (research/packets/<hash>-<n>.json), so a
              // reset would collide with the main run's packets. The pass
              // raises this step's limit by one instead (PB-018's raise).
              maxAttempts: step.attempts + 1,
              status: 'planned' as const,
              note: 'reopened for a follow-up pass: a hand-supplied document was added',
            }
          : step,
      ),
      history: [
        ...savedPlan.history,
        {
          revision,
          at,
          reason: 'follow-up pass under its own authorization',
          changes: [
            `reopened ${waitingIds.length} field(s) waiting on a hand-supplied document: ${waitingIds.join(', ')}`,
            'each reopened step raises its attempt limit by one, so the pass is its own attempt',
            'the pass budget starts at zero; the prior spend is in the prior receipt',
            `the plan's readable documents include ${captured.length} captured source(s)`,
          ],
        },
      ],
    });
    saveLeadPlan(workspacePath, plan);
    // The pass's own authorization pays for its own requests: the ledger
    // restarts at zero (the main run's counters are in its receipt).
    saveLeadRunLedger(workspacePath, prepared.taskId, {
      requests: 0,
      reviewRequests: 0,
      launches: 0,
      launchesThatSent: 0,
    });
    const pass = existsSync(join(workspacePath, 'research'))
      ? readdirSync(join(workspacePath, 'research'))
          .map((name) => /^lead-follow-up-attempt-(\d+)\.json$/.exec(name)?.[1])
          .filter((n): n is string => n !== undefined)
          .map(Number)
          .reduce((max, n) => Math.max(max, n), 0) + 1
      : 1;
    const markerPath = writeFollowUpAttemptMarker(workspacePath, {
      pass,
      taskId: prepared.taskId,
      authorizationSha256: options.authorizationSha256,
      startedAt: at,
      waitingFieldIds: waitingIds,
    });
    if (briefs.length > 0) {
      prepared.taskDecorator = (task) => `${task}\n${suppliedSourceTaskSection(briefs)}`;
    }
    return { prepared, pass, waiting, markerPath };
  } catch (cause) {
    await closeLeadRun(prepared);
    if (cause instanceof LeadRunError) throw cause;
    throw new LeadRunError(
      `the follow-up pass could not be prepared: ${cause instanceof Error ? cause.message : String(cause)}`,
      'workspace',
    );
  }
}
