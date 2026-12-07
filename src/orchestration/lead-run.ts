/**
 * PB-066: the Workspace Lead's loop driver — the command-shaped engine that
 * runs research steps until the plan is done or the ONE run budget is
 * spent.
 *
 * One budget: the caller builds PB-014 limits from the run's authorization
 * and passes them once; the Lead's plan persists the budget's resume state
 * between steps, so every step draws on the same allowance and a resumed
 * run continues it (never re-seeds it).
 *
 * One coverage owner: the Lead. The driver adopts a fresh workspace's
 * coverage (the Lead initializes it) and refuses a workspace whose coverage
 * was already ADVANCED outside the Lead — records beyond `pending` with no
 * Lead plan mean another driver moved them, and two movers would corrupt
 * each other's state.
 *
 * Resume: the Lead saves coverage before the plan and reconciles on the
 * next call, so an interrupted run loses no finished field and never
 * relaunches one. `signal` (Ctrl+C) stops the loop between steps and
 * returns `interrupted`; the on-disk state is the resume point.
 *
 * After each round, and at the end: the Lead's saved packets are ingested
 * into the evidence store (`readSavedPacketsAndIngest` — its first driver),
 * field coverage is finalized, claims are verified against the run's
 * extraction, and a finished or budget-exhausted run compiles and saves the
 * research result for what compiled.
 *
 * PB-069: with a `runBudget` (the Lead command's wiring,
 * src/orchestration/lead-command.ts) the Lead step, the runtime, and the
 * reviewer draw on one allowance, each turn counted once, and the
 * authorization's maxRequests counts MODEL requests. A source captured in a
 * round is extracted before that round's claims are verified. Verification
 * after each round runs without the support reviewer; the final
 * verification, for every way a run ends except an interrupt, runs with it,
 * so no claim's review is paid for twice. A launch refused before sending
 * because of the run's wiring stops the run with a `configuration` error.
 */
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import {
  existsSync,
  openSync,
  closeSync,
  readdirSync,
  readFileSync,
  writeSync,
  fsyncSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { IsoDate } from '../schemas/project-input.js';
import type { BudgetLimits } from '../schemas/run-record.js';
import { LeadPlan, stepMaxAttempts } from '../schemas/workspace-lead.js';
import type { CoverageState, FieldCoverage } from '../schemas/field-coverage.js';
import type { HarnessRuntime } from '../harness/types.js';
import { getField } from '../schemas/field-catalog.js';
import { finalizeFieldCoverage } from './field-completion.js';
import { readFieldCoverage, reopenFields } from './field-coverage.js';
import { ingestResearchBatch, readSavedPacketsAndIngest } from './packet-ingestion.js';
import { extractWorkspaceDocuments } from '../documents/extraction.js';
import { prepareEvidenceOutput } from '../evidence/prepare-output.js';
import { readFieldReading } from '../evidence/finding-rules.js';
import { Finding } from '../schemas/finding.js';
import { saveResearchResult } from '../output/research-result.js';
import { readEvidenceStore } from '../evidence/store.js';
import {
  verifyTaskClaims,
  type PassageSupportReviewer,
  type SavedRecordReader,
} from '../evidence/verify-claims.js';
import {
  parseClaimVerificationRecord,
  setAsideCandidates,
  type CandidateVerification,
  type ClaimVerificationRecord,
  type TypedValueMapping,
  type VerificationCheck,
} from '../schemas/verification.js';
import type { EvidenceItem, ProposedFact } from '../schemas/evidence.js';
import type { FindingValue } from '../schemas/finding.js';
import { normalizeQuoted } from '../schemas/document-research.js';
import { carriesValue } from '../evidence/value-match.js';
import { zoneCodeKey } from './standards-stage.js';
import { leadRederiver, planLeadDerivation, type AdoptedZoneCode } from './lead-derivations.js';
import {
  CAPTURED_MANIFEST_PATH,
  suppliedByHand as isSuppliedByHand,
} from '../schemas/source-capture.js';
import { readCapturedManifest } from './source-capture.js';
import { parseResearchPacket, type ResearchPacket } from '../schemas/research-packet.js';
import {
  REFUSED_FETCHES_PATH,
  type RefusedFetchRecord,
  waitingOnDocumentFields,
  type WaitingOnDocument,
} from '../schemas/refused-fetch.js';
import { readRefusedFetches } from './fetch-refusals.js';
import type { FetchRefusalRecorder } from './fetch-refusals.js';
import { LEAD_PACKETS_DIR } from './lead-state.js';
import { loadLeadState } from './lead-state.js';
import { LEAD_PLAN_FILE, readLeadPlan, saveLeadPlan } from './lead-plan.js';
import { acquireLeadLock } from './lead-lock.js';
import { runLeadStep, type LeadStepSummary } from './lead-step.js';
import type { LeadDispatch } from './lead-dispatch.js';
import { canonicalJson, readArtifactJson, readTaskContext } from './task-artifacts.js';
import type { DiagnosticRecorder } from './diagnostics.js';
import { ClaudeModel } from '../harness/claude-config.js';
import { readLeadRunLedger, saveLeadRunLedger, type LeadRunBudget } from './lead-run-budget.js';
import {
  BudgetController,
  BudgetError,
  type BudgetResumeState,
  type UsageTotals,
} from './budget-controller.js';

/** Where the CLI's run guards live, relative to the workspace. */
export const LEAD_ATTEMPT_FILE = 'research/lead-attempt.json';
export const LEAD_RECEIPT_FILE = 'research/lead-receipt.json';

export class LeadRunError extends Error {
  constructor(
    message: string,
    readonly code: 'coverage-owner' | 'workspace' | 'configuration' = 'workspace',
  ) {
    super(message);
    this.name = 'LeadRunError';
  }
}

/**
 * One owner for field coverage: a workspace whose coverage records have
 * moved past `pending` without a Lead plan was advanced by another driver,
 * and this driver refuses to double-drive it. A fresh workspace (no
 * coverage, or coverage still all-pending with no plan) is adopted — the
 * Lead initializes and owns coverage from here on.
 */
export function assertLeadOwnsCoverage(workspacePath: string): void {
  const planPath = join(resolve(workspacePath), LEAD_PLAN_FILE);
  if (existsSync(planPath)) return; // a Lead run already owns this workspace
  const coveragePath = join(resolve(workspacePath), 'coverage/field-coverage.json');
  if (!existsSync(coveragePath)) return; // fresh: the Lead will initialize it
  const loaded = loadLeadState(workspacePath);
  if (!loaded.ok) return; // unreadable state surfaces its own errors later
  const advanced = loaded.state.coverage.records.filter((record) => record.state !== 'pending');
  if (advanced.length > 0) {
    throw new LeadRunError(
      `${advanced.length} coverage record(s) were advanced outside the Workspace Lead ` +
        '(no Lead plan exists); one driver owns field coverage, so this run refuses to start',
      'coverage-owner',
    );
  }
}

/** The run authorization the CLI validates: it pays for ONE Lead run. */
export const LeadAuthorization = z.strictObject({
  ceilingUsd: z.number().positive(),
  maxRequests: z.number().int().positive(),
  authorizedBy: z.string().trim().min(1).max(128),
  date: IsoDate,
  /** The model every launch and review uses (PB-069); Sonnet 5.5 when
   * omitted. The cost arithmetic is priced on it. */
  model: ClaudeModel.optional(),
});
export type LeadAuthorization = z.infer<typeof LeadAuthorization>;

/** Exclusive create + fsync: the attempt marker is never silently reused. */
export function writeAttemptMarker(
  workspacePath: string,
  marker: { taskId: string; authorizationSha256: string; startedAt: string },
): void {
  const target = join(resolve(workspacePath), LEAD_ATTEMPT_FILE);
  if (existsSync(target)) {
    throw new LeadRunError(
      `${LEAD_ATTEMPT_FILE} already exists: this workspace was already driven once; ` +
        'a second drive is refused',
    );
  }
  const bytes = `${JSON.stringify(marker, null, 2)}\n`;
  const fd = openSync(target, 'wx');
  try {
    writeSync(fd, Buffer.from(bytes, 'utf8'));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** The end-of-run receipt: what ran, what it cost, where it stopped. */
export function writeReceipt(workspacePath: string, receipt: Record<string, unknown>): string {
  const target = join(resolve(workspacePath), LEAD_RECEIPT_FILE);
  const bytes = `${JSON.stringify(receipt, null, 2)}\n`;
  const fd = openSync(target, 'wx');
  try {
    writeSync(fd, Buffer.from(bytes, 'utf8'));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return LEAD_RECEIPT_FILE;
}

/** The budget ONE authorization pays for: its ceiling becomes the run's
 * cost bound, and its request cap is returned for the driver to enforce —
 * BudgetLimits has no request dimension, so the driver counts launches
 * against `maxRequests` itself (PB-066 review). */
export function budgetLimitsFromAuthorization(
  authorization: LeadAuthorization,
  elapsedMs: number,
): { limits: BudgetLimits; maxRequests: number } {
  return {
    limits: {
      // Rounds are bounded by requests, and the plan caps rounds at 64.
      maxResearchRounds: Math.min(64, Math.max(1, authorization.maxRequests)),
      maxDelegationDepth: 1,
      maxTokens: 4_000_000,
      maxToolCalls: 2_000,
      maxElapsedMs: elapsedMs,
      maxEstimatedCostUsd: authorization.ceilingUsd,
    },
    maxRequests: authorization.maxRequests,
  };
}

export interface LeadResearchOptions {
  runtime: HarnessRuntime;
  /** The request's task id: extraction, verification, and the result. */
  taskId: string;
  /** Caller-local root the task documents resolve against (PB-020). */
  inputBundleRoot: string;
  /** THE budget: built from the authorization by the caller, spent across
   * every step of the whole run (the plan persists its resume state). */
  budgetLimits: BudgetLimits;
  /** The real-agent dispatcher; the default step launch when omitted. */
  dispatch?: LeadDispatch;
  /** The authorization's request cap; the driver stops the loop when the
   * launches spent reach it (BudgetLimits has no request dimension). */
  maxRequests?: number;
  /** Optional support reviewer; verification runs either way. It is used
   * only by the final verification (PB-069). */
  supportReviewer?: PassageSupportReviewer;
  /**
   * PB-073: a saved-record reader for lookup records saved and hash-checked
   * BEFORE the run (a case's input bundle, as the evaluation runner's
   * Sanger reader). Never for sources captured during the run: those are
   * checked through extraction and the support review. Absent by default.
   */
  recordReader?: SavedRecordReader;
  /** PB-069: the run's ONE budget, shared with the runtime and reviewer
   * that record every turn into it. When given, `maxRequests` is ignored:
   * the budget counts model requests itself. */
  runBudget?: LeadRunBudget;
  /** PB-069: checked before every step; false stops the run as
   * budget-exhausted instead of launching what it cannot pay for. */
  canAffordLaunch?: () => boolean;
  /** PB-076: the run's refusal recorder, passed to each step so a launch
   * whose source refused the download ends the field waiting on a
   * document. The durable record is on disk either way. */
  refusals?: FetchRefusalRecorder;
  verifiedOn: IsoDate;
  maxRounds?: number;
  signal?: AbortSignal;
  now?: () => Date;
  runId?: string;
  diagnostics?: DiagnosticRecorder;
}

export type LeadResearchOutcome = 'finished' | 'budget-exhausted' | 'interrupted';

export interface LeadResearchResult {
  outcome: LeadResearchOutcome;
  steps: number;
  rounds: number;
  coverage: Record<CoverageState, number>;
  /** The saved research result, when the run finished or stopped on its
   * budget with at least one compiled field. */
  researchResultPath?: string;
  /** The last verification record, when verification ran. */
  verificationPath?: string;
  ingestionBatchId?: string;
  /**
   * Each completed field the result leaves out, with why (declared, never
   * silent); those fields are remaining in coverage (PB-070).
   */
  compilationLimitations?: string[];
  /** Every fetch a source refused during the run, in refusal order
   * (PB-076); omitted when the run recorded none. */
  refusedFetches?: RefusedFetchRecord[];
  /** Fields still waiting on a hand-supplied document, each with the
   * refused URLs that put it there (PB-076); omitted when none. */
  waitingOnDocument?: WaitingOnDocument[];
  /**
   * Fields this run reopened because an earlier run stopped on them (its
   * caps left them unresearched, or their finding did not compile); absent
   * on a fresh run or when none were.
   */
  reopenedFieldIds?: string[];
  /** Why the run stopped, in words (PB-069). */
  stopReason?: string;
  /** True when the final verification ran with the support reviewer. */
  finalVerificationReviewed: boolean;
  /** The extraction snapshot the final verification used. */
  extractionPath: string;
}

/** A requested field the Lead completed but could not put in the result, and why. */
export interface UncompiledField {
  fieldId: string;
  reason: string;
}

/**
 * The zone code the Table 2-3 rules need for min_lot_area and max_density:
 * the adopted `land_use.base_zoning_code` packet's value, with the adopted
 * evidence item that states it. Only the adopted packet's facts count, so a
 * retried field's earlier attempt cannot make the code ambiguous, and codes
 * written "AE20" and "AE-20" are one code (`zoneCodeKey`). Undefined when
 * the field has no evidenced packet, a stored conflict, or no adopted fact
 * whose value is the code.
 */
function adoptedZoneCode(
  workspacePath: string,
  state: ReturnType<typeof readEvidenceStore>,
): AdoptedZoneCode | undefined {
  const fieldId = 'land_use.base_zoning_code';
  if (state.conflicts.some((conflict) => conflict.subjectId === fieldId)) return undefined;
  const packet = latestPacket(workspacePath, fieldId);
  if (packet?.resolutionStatus !== 'evidenced' || packet.value === undefined) return undefined;
  const adopted = adoptedFactIds(state, packet);
  const key = zoneCodeKey(packet.value);
  const stating = state.evidence
    .filter(
      (item) =>
        item.subjectId === fieldId &&
        adopted(item.fact.factId) &&
        zoneCodeKey(item.fact.value) === key,
    )
    .sort((a, b) => (a.evidenceId < b.evidenceId ? -1 : a.evidenceId > b.evidenceId ? 1 : 0));
  const evidence = stating[0];
  return evidence === undefined ? undefined : { code: evidence.fact.value.trim(), evidence };
}

/**
 * The URL-named limitation reason for a field waiting on a hand-supplied
 * document (PB-076): the run recorded refused fetches for it and it ended
 * `requires-document`. Undefined when the field is not waiting on a
 * document — the caller keeps its own reason then.
 */
function waitingOnDocumentReason(
  coverage: FieldCoverage,
  fieldId: string,
  refusalEntries: readonly RefusedFetchRecord[],
): string | undefined {
  const record = coverage.records.find((candidate) => candidate.fieldId === fieldId);
  if (record?.findingStatus !== 'requires-document') return undefined;
  const waiting = waitingOnDocumentFields(refusalEntries).find(
    (candidate) => candidate.fieldId === fieldId,
  );
  if (waiting === undefined || waiting.urls.length === 0) return undefined;
  const refusal = refusalEntries.find((entry) => entry.url === waiting.urls[0]);
  return (
    `waiting on a document: ${waiting.urls[0]} was refused by its source` +
    (refusal !== undefined
      ? ` (${refusal.reason}${refusal.status !== undefined ? ` ${refusal.status}` : ''})`
      : '') +
    '; supply the document by hand, then run the follow-up pass'
  );
}

/**
 * A limitation status the Lead compiled from a packet (not-found,
 * unavailable, not-applicable, requires-document). It claims no value, so
 * there is nothing for verification to verify and it skips the gate.
 */
interface StatusFinding {
  fieldId: string;
  decision: { finding: Finding } & Record<string, unknown>;
}

/** A finding the Lead compiled, before the verification gate decides whether it is published. */
interface CompiledField {
  fieldId: string;
  /** The finding decision handed to prepareEvidenceOutput. */
  decision: {
    finding: { fieldId: string; status: 'evidenced' | 'derived' } & Record<string, unknown>;
  } & Record<string, unknown>;
  /** Set when code computed the value: the computed evidence item and what it read. */
  derivation?: { evidenceId: string; inputEvidenceIds: string[]; inputFieldIds: string[] };
}

/**
 * A fact whose value is its whole quoted passage: it quotes the source as
 * context and states no separate value of its own (PB-057's quotation).
 */
const quotesWholePassage = (fact: ProposedFact): boolean =>
  fact.derivation === 'direct-source-quotation' &&
  normalizeQuoted(fact.value) === normalizeQuoted(fact.supportingPassage);

/**
 * The same-value rule for a non-list field, or why it fails (undefined when
 * the evidence agrees). Only value-bearing facts are compared as values:
 * each one that code can type must type to the packet's value, and those
 * code cannot type must be one value. A fact quoting its whole passage
 * (context, LEAD_VALUE_FORMAT_INSTRUCTIONS) is not a second value: it must
 * carry the packet's value (a text field's value in its words; any other
 * kind, when the quotation types, typed the same), and verification checks
 * it as it checks every fact.
 */
function sameValueDisagreement(
  fieldId: string,
  kind: string,
  packetValue: string,
  value: FindingValue,
  items: readonly EvidenceItem[],
  zoneCode: string | undefined,
): string | undefined {
  const read = (raw: string) => readFieldReading(fieldId, raw, zoneCode);
  const differs = (raw: string): string | undefined => {
    const reading = read(raw);
    return !('refused' in reading) && canonicalJson(reading) !== canonicalJson(value)
      ? `the evidence reads as ${JSON.stringify(reading.value)} but the packet's value reads as ` +
          JSON.stringify(value.value)
      : undefined;
  };
  const valueBearing = items.filter((item) => !quotesWholePassage(item.fact));
  for (const item of valueBearing) {
    const reason = differs(item.fact.value);
    if (reason !== undefined) return reason;
  }
  const untyped = new Set(
    valueBearing
      .filter((item) => 'refused' in read(item.fact.value))
      .map((item) => item.fact.value.trim()),
  );
  if (untyped.size > 1) {
    return (
      `the packet claims evidenced but the ingested evidence carries ${untyped.size} ` +
      'different values; the disagreement is not compiled'
    );
  }
  for (const item of items.filter((entry) => quotesWholePassage(entry.fact))) {
    if (kind === 'text') {
      if (!carriesValue(normalizeQuoted(item.fact.value), normalizeQuoted(packetValue))) {
        return (
          `the quoted evidence "${item.fact.value.slice(0, 120)}" does not state the packet's value ` +
          `"${packetValue.slice(0, 120)}"; the disagreement is not compiled`
        );
      }
      continue;
    }
    const reason = differs(item.fact.value);
    if (reason !== undefined) return reason;
  }
  return undefined;
}

/** Compile the research result's findings from what ingestion adopted.
 * Deterministic over the evidence store's own packets: an `evidenced` (or,
 * for a value code computes, `derived`) packet becomes its field's finding,
 * with the ingested evidence and the packet as the decision's references.
 * The typed value comes from code (`readFieldReading`, the rule the
 * evaluation runner uses, or a Lead derivation re-run during verification,
 * lead-derivations.ts), never from the model alone (PB-070). A completed
 * field that cannot be compiled is returned with its reason, never silently
 * dropped. What compiles is not yet published: `gateOnVerification` decides
 * that from the final verification record. */
function compilePreparedInput(
  workspacePath: string,
  taskId: string,
): {
  patchId: string;
  compiled: CompiledField[];
  statusFindings: StatusFinding[];
  uncompiled: UncompiledField[];
  verificationMappings: TypedValueMapping[];
  /** Values computed in code whose evidence item the store does not hold yet. */
  unstoredDerivations: EvidenceItem[];
} {
  const { request } = readTaskContext(workspacePath, taskId);
  const state = readEvidenceStore(resolve(workspacePath), taskId);
  const coverage = readFieldCoverage(workspacePath);
  // PB-076: what the run's sources refused, so a waiting field's reason
  // names the URL instead of reading as "not found".
  const refusalEntries = readRefusedFetches(resolve(workspacePath), taskId).entries;
  const completed = new Set(
    coverage.records.filter((record) => record.state === 'completed').map((r) => r.fieldId),
  );
  const zone = adoptedZoneCode(workspacePath, state);
  const zoneCode = zone?.code;
  const storedIds = new Set(state.evidence.map((item) => item.evidenceId));
  const exportable = new Set(state.exportSources.map((source) => source.sourceId));
  const compiled: CompiledField[] = [];
  const statusFindings: StatusFinding[] = [];
  const uncompiled: UncompiledField[] = [];
  const verificationMappings: TypedValueMapping[] = [];
  const unstoredDerivations: EvidenceItem[] = [];
  for (const fieldId of request.requestedFieldIds) {
    // Only completed fields have a finding to compile; the rest are
    // already remaining in coverage.
    if (!completed.has(fieldId)) continue;
    const refuse = (reason: string): void => {
      uncompiled.push({ fieldId, reason });
    };
    // Stored conflicts cannot be silently resolved by export: a field with
    // recorded disagreement is not compiled (PB-066 review).
    if (state.conflicts.some((conflict) => conflict.subjectId === fieldId)) {
      refuse('stored conflicts are not compiled by the deterministic builder');
      continue;
    }
    const packet = latestPacket(workspacePath, fieldId);
    if (packet === undefined) {
      refuse('no saved packet for this completed field');
      continue;
    }
    if (
      (packet.resolutionStatus !== 'evidenced' && packet.resolutionStatus !== 'derived') ||
      packet.value === undefined
    ) {
      // A field waiting on a hand-supplied document keeps PB-076's path.
      const waiting = waitingOnDocumentReason(coverage, fieldId, refusalEntries);
      if (waiting !== undefined) {
        refuse(waiting);
        continue;
      }
      const limitation = limitationFinding(fieldId, packet, exportable);
      if ('refused' in limitation) {
        refuse(limitation.refused);
        continue;
      }
      statusFindings.push({
        fieldId,
        decision: {
          finding: limitation.finding,
          evidenceIds: [],
          packetIds: [packet.packetId],
          valueMappings: [],
          rationale:
            `Compiled from the accepted packet ${packet.packetId}, which recorded ` +
            `${packet.resolutionStatus}; the status and its notes are the specialist's own, ` +
            'carried without a value.',
        },
      });
      continue;
    }
    const field = getField(fieldId);
    if (field === undefined) {
      refuse('not a catalog field');
      continue;
    }
    // Only the adopted packet's evidence: the store keeps every attempt's
    // facts, and a retried field's earlier attempt (an audit correction, or
    // a packet left by a crash) must not collide with the value adopted now.
    // Ingestion scopes each fact id to its packet (`<fact>@<packetId>`).
    const adopted = adoptedFactIds(state, packet);
    const items = state.evidence.filter(
      (item) => item.subjectId === fieldId && adopted(item.fact.factId),
    );
    if (items.length === 0) {
      refuse("no ingested evidence carries the packet's value");
      continue;
    }

    // A value code computes from the cited inputs (density and minimum lot
    // area from the zone code, acreage from a cited area): published from
    // the computed item, which verification re-derives, never from the
    // packet's own reading.
    const plan = planLeadDerivation({ taskId, fieldId, packet, adopted: items, zone });
    if (plan.kind === 'refused') {
      refuse(plan.reason);
      continue;
    }
    if (plan.kind === 'derived') {
      const { derivation } = plan;
      const computed = derivation.evidence;
      if (!storedIds.has(computed.evidenceId)) {
        unstoredDerivations.push(computed);
        refuse('its computed value is not stored yet');
        continue;
      }
      const derivedStatus = packet.resolutionStatus === 'derived';
      if (derivedStatus && derivation.inputFieldIds.length === 0) {
        refuse(
          `the packet reports a derived value, but ${fieldId} is computed from its own cited ` +
            'evidence, not from other findings; a derived finding names other findings as its ' +
            'inputs (ADR 0001), so the packet must report it evidenced',
        );
        continue;
      }
      const base = {
        fieldId,
        value: derivation.value,
        sourceIds: [computed.fact.sourceId],
        candidates: [],
        documentTypes: [],
      };
      compiled.push({
        fieldId,
        decision: {
          finding: derivedStatus
            ? {
                ...base,
                status: 'derived',
                inputFactIds: derivation.inputFieldIds,
                method: derivation.method,
              }
            : { ...base, status: 'evidenced', inputFactIds: [] },
          evidenceIds: [computed.evidenceId],
          packetIds: [packet.packetId],
          valueMappings: derivedStatus
            ? []
            : [{ evidenceId: computed.evidenceId, value: derivation.value }],
          rationale:
            `Computed in code from the evidence the accepted packet ${packet.packetId} cites: ` +
            `${derivation.method}. Verification re-derives it from the stored inputs.`,
        },
        derivation: {
          evidenceId: computed.evidenceId,
          inputEvidenceIds: derivation.inputEvidenceIds,
          inputFieldIds: derivation.inputFieldIds,
        },
      });
      verificationMappings.push({ evidenceId: computed.evidenceId, value: derivation.value });
      continue;
    }
    if (packet.resolutionStatus === 'derived') {
      refuse(
        "the packet's derived status is not compiled: no rule code can re-run computes this " +
          "field from the packet's cited evidence, so the value cannot be verified",
      );
      continue;
    }

    // The typed value comes from code, by the evaluation runner's rule. An
    // empty list is an explicit "none found" (ADR 0001 allows it; it is
    // published only when a fact stating the absence verifies).
    const value = readFieldReading(fieldId, packet.value, zoneCode, { allowEmptyList: true });
    if ('refused' in value) {
      refuse(`the packet's value "${packet.value}" could not be typed: ${value.refused}`);
      continue;
    }
    if (value.kind !== field.valueKind) {
      refuse(`the packet's value typed as ${value.kind}, but the field is ${field.valueKind}`);
      continue;
    }
    // The export refuses findings whose evidence disagrees with the claimed
    // value. A list's evidence is one item per fact (PB-059): each must be
    // an item of the typed list (an empty list's facts state the absence).
    // Any other kind follows the same-value rule (sameValueDisagreement).
    if (value.kind === 'list') {
      const entries = value.value as string[];
      const listed = new Set(entries.map((entry) => entry.trim()));
      const stray =
        entries.length === 0
          ? undefined
          : items.find(
              (item) =>
                !listed.has(item.fact.value.trim()) &&
                item.fact.value.trim() !== packet.value!.trim(),
            );
      if (stray !== undefined) {
        refuse(`the evidence value "${stray.fact.value}" is not an item of the packet's list`);
        continue;
      }
    } else {
      const disagreement = sameValueDisagreement(
        fieldId,
        field.valueKind,
        packet.value,
        value,
        items,
        zoneCode,
      );
      if (disagreement !== undefined) {
        refuse(disagreement);
        continue;
      }
    }
    compiled.push({
      fieldId,
      decision: {
        finding: {
          status: 'evidenced',
          fieldId,
          value,
          sourceIds: [...new Set(items.map((item) => item.fact.sourceId))].sort(),
          inputFactIds: [],
          candidates: [],
          documentTypes: [],
        },
        evidenceIds: items.map((item) => item.evidenceId),
        packetIds: [packet.packetId],
        valueMappings: items.map((item) => ({ evidenceId: item.evidenceId, value })),
        rationale:
          `Compiled from the accepted packet ${packet.packetId}; evidence as ingested by the Lead; ` +
          `code typed the packet's value as ${value.kind} ${JSON.stringify(value.value)}.`,
      },
    });
    // PB-073: what verification checks each evidence item against. A list
    // is verified per item, against the place it was read (PB-059's rule):
    // a fact naming one item is checked as that one-item list, and only a
    // fact quoting the whole list is checked against the whole list. Every
    // other kind is checked as the field's typed value.
    for (const item of items) {
      if (value.kind === 'list') {
        const entry = item.fact.value.trim();
        const own = (value.value as string[]).find((listed) => listed.trim() === entry);
        verificationMappings.push({
          evidenceId: item.evidenceId,
          value: own !== undefined ? { kind: 'list', value: [own] } : value,
        });
      } else {
        verificationMappings.push({ evidenceId: item.evidenceId, value });
      }
    }
  }
  return {
    patchId: `patch-${taskId}`,
    compiled,
    statusFindings,
    uncompiled,
    verificationMappings,
    unstoredDerivations,
  };
}

/** The first failed check a verdict rests on, as a short parenthetical. */
function failureNote(checks: readonly VerificationCheck[]): string {
  const failed = checks.find((check) => !check.passed);
  if (failed?.note === undefined) return '';
  const note = failed.note.trim().replace(/\.$/, '');
  return ` (${note.length > 300 ? `${note.slice(0, 297)}...` : note})`;
}

/**
 * The verification gate: which compiled findings the saved result
 * publishes. A finding is published only when the final verification
 * verified what it rests on:
 *
 * - a value stated by the evidence: the field's subject verdict is
 *   `verified` (every value-bearing fact verified, the packet's value is
 *   anchored in one of them, and no check failed);
 * - a value computed in code: its computed item verified by re-derivation,
 *   and every input it read verified (a context quotation that claims no
 *   value counts when it passed its source and wording checks); a `derived`
 *   finding is published only when the findings it names as inputs are.
 *
 * Every other verdict leaves the field remaining, with the verdict and its
 * first failed check as the reason. That includes `unverifiable` because
 * the support review did not run — no reviewer configured, a failed review
 * call, or the run budget refused the review: support was never confirmed,
 * so the field is not published, and the reason says why (a resumed run
 * reopens it).
 */
function gateOnVerification(
  compiled: readonly CompiledField[],
  record: ClaimVerificationRecord | undefined,
): { published: CompiledField[]; held: UncompiledField[] } {
  if (record === undefined) {
    return {
      published: [],
      held: compiled.map((entry) => ({
        fieldId: entry.fieldId,
        reason: 'not published: no verification record was saved for this run',
      })),
    };
  }
  const subjects = new Map(record.subjects.map((subject) => [subject.subjectId, subject]));
  const candidates = new Map<string, CandidateVerification>();
  for (const subject of record.subjects) {
    for (const candidate of subject.candidates) {
      if (candidate.evidenceId !== undefined) candidates.set(candidate.evidenceId, candidate);
    }
  }
  const held: UncompiledField[] = [];
  const publishedIds = new Set<string>();
  const reasonFor = (entry: CompiledField): string | undefined => {
    if (entry.derivation === undefined) {
      const subject = subjects.get(entry.fieldId);
      if (subject === undefined) return 'not published: verification recorded no verdict for it';
      if (subject.verdict === 'verified') return undefined;
      const setAside = setAsideCandidates(subject);
      return (
        `not published: its verification verdict is ${subject.verdict}` +
        failureNote([
          ...subject.checks,
          ...subject.candidates
            .filter((candidate) => !setAside.has(candidate))
            .flatMap((candidate) => candidate.checks),
        ])
      );
    }
    const computed = candidates.get(entry.derivation.evidenceId);
    if (computed === undefined) {
      return 'not published: verification recorded no verdict for its computed value';
    }
    if (computed.verdict !== 'verified') {
      return (
        `not published: its computed value's verification verdict is ${computed.verdict}` +
        failureNote(computed.checks)
      );
    }
    for (const evidenceId of entry.derivation.inputEvidenceIds) {
      const input = candidates.get(evidenceId);
      if (input === undefined) {
        return `not published: verification recorded no verdict for its input ${evidenceId}`;
      }
      if (input.verdict !== 'verified' && input.claimsValue !== false) {
        return (
          `not published: its input ${evidenceId} has the verification verdict ${input.verdict}` +
          failureNote(input.checks)
        );
      }
    }
    const missing = entry.derivation.inputFieldIds.filter(
      (fieldId) => entry.decision.finding.status === 'derived' && !publishedIds.has(fieldId),
    );
    if (missing.length > 0) {
      return `not published: the finding it is derived from (${missing.join(', ')}) is not published`;
    }
    return undefined;
  };
  // Derived findings last: they are published only beside their inputs.
  const ordered = [
    ...compiled.filter((entry) => entry.decision.finding.status !== 'derived'),
    ...compiled.filter((entry) => entry.decision.finding.status === 'derived'),
  ];
  for (const entry of ordered) {
    const reason = reasonFor(entry);
    if (reason === undefined) publishedIds.add(entry.fieldId);
    else held.push({ fieldId: entry.fieldId, reason });
  }
  return { published: compiled.filter((entry) => publishedIds.has(entry.fieldId)), held };
}

/**
 * Reopen, for a resumed run, the fields an earlier run stopped on rather
 * than finished. At the end of a run every unfinished field is marked
 * remaining in coverage, so the next run's reconciliation would read them
 * as final and drop them. A field is stopped, not final, when coverage says
 * remaining and its step still has attempts left: still planned (the
 * driver's caps stopped before launching it), done (its finding did not
 * compile, PB-070), or dropped by a budget stop (which drops every open
 * step, attempts left or not). A step is otherwise dropped only once its
 * attempts are spent, and such a field stays dropped. Each reopened field
 * goes back to pending and planned, within its own attempt limit. Returns
 * the reopened field IDs (none for a fresh run).
 */
function reopenStoppedFields(workspacePath: string, now?: () => Date): string[] {
  const plan = readLeadPlan(workspacePath);
  if (plan === undefined) return [];
  const coverage = readFieldCoverage(workspacePath);
  const remaining = new Set(
    coverage.records.filter((record) => record.state === 'remaining').map((r) => r.fieldId),
  );
  const stopped = plan.steps.filter(
    (step) =>
      remaining.has(step.fieldId) &&
      (step.status === 'planned' || step.status === 'done' || step.status === 'dropped') &&
      step.attempts < stepMaxAttempts(step, plan),
  );
  if (stopped.length === 0) return [];
  const lock = acquireLeadLock(workspacePath, now);
  if (!lock.ok) throw new LeadRunError(`cannot resume the run: ${lock.message}`);
  try {
    const fieldIds = stopped.map((step) => step.fieldId);
    reopenFields(workspacePath, fieldIds);
    const reopened = new Set(fieldIds);
    const revision = plan.revision + 1;
    saveLeadPlan(
      workspacePath,
      LeadPlan.parse({
        ...plan,
        steps: plan.steps.map((step) =>
          reopened.has(step.fieldId)
            ? {
                ...step,
                status: 'planned',
                note: 'reopened by a resumed run: an earlier run stopped before finishing it',
              }
            : step,
        ),
        revision,
        history: [
          ...plan.history,
          {
            revision,
            at: (now ?? (() => new Date()))().toISOString(),
            reason: 'a resumed run reopened the fields an earlier run stopped on',
            changes: fieldIds.map((fieldId) => `${fieldId}: reopened (remaining -> pending)`),
          },
        ],
      }),
    );
    return fieldIds;
  } finally {
    lock.release();
  }
}

const LIMITATION_STATUSES: ReadonlySet<string> = new Set([
  'not-found',
  'unavailable',
  'not-applicable',
  'requires-document',
]);

/**
 * A limitation finding from a packet that recorded one (not-found,
 * unavailable, not-applicable, requires-document). The sponsor's format
 * counts these as answers, so a run that stated them honestly no longer
 * reports the field as remaining. Everything comes from the packet: its
 * cited sources (only those with export metadata), its limitations as the
 * search notes or reason, and, for requires-document, the documents its
 * open questions name. A packet missing what the status needs (a
 * not-applicable with no source, a requires-document naming no document)
 * stays remaining with the reason. `derived` packets are compiled only
 * where code computes the value (lead-derivations.ts).
 */
function limitationFinding(
  fieldId: string,
  packet: ResearchPacket,
  exportable: ReadonlySet<string>,
): { finding: Finding } | { refused: string } {
  const status = packet.resolutionStatus;
  if (!LIMITATION_STATUSES.has(status)) {
    return { refused: `the packet's ${status} status is not compiled into the result` };
  }
  const sourceIds = [
    ...new Set(packet.sources.map((source) => source.sourceId).filter((id) => exportable.has(id))),
  ].sort();
  const notes = [...packet.limitations.inputLimitations, ...packet.limitations.toolLimitations]
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .join(' ');
  const base = { fieldId, sourceIds, inputFactIds: [], candidates: [], documentTypes: [] };
  let candidate: Record<string, unknown>;
  if (status === 'not-found') {
    candidate = { ...base, status, ...(notes !== '' ? { searchNotes: notes } : {}) };
  } else if (status === 'requires-document') {
    const questions = packet.openQuestions.filter(
      (question) => question.subjectId === undefined || question.subjectId === fieldId,
    );
    const documentTypes = [
      ...new Set(
        questions.flatMap((question) =>
          question.requestedDocuments.map((document) => document.trim()).filter((d) => d !== ''),
        ),
      ),
    ];
    const blockers = questions.map((question) => question.blocker.trim()).join(' ');
    candidate = { ...base, status, documentTypes, reason: blockers !== '' ? blockers : notes };
  } else {
    candidate = { ...base, status, reason: notes };
  }
  const parsed = Finding.safeParse(candidate);
  return parsed.success
    ? { finding: parsed.data }
    : {
        refused:
          `the packet's ${status} status lacks what the output needs: ` +
          parsed.error.issues.map((issue) => issue.message).join('; '),
      };
}

/**
 * The packet ingestion adopted for a field: its latest attempt. The packets
 * live as files (sha256(fieldId)-attempt.json).
 */
function latestPacket(workspacePath: string, fieldId: string): ResearchPacket | undefined {
  const dir = join(resolve(workspacePath), LEAD_PACKETS_DIR);
  if (!existsSync(dir)) return undefined;
  const fieldHash = createHash('sha256').update(fieldId).digest('hex');
  const attempts = readdirSync(dir)
    .filter((name) => name.startsWith(`${fieldHash}-`) && name.endsWith('.json'))
    .map((name) => Number(name.slice(fieldHash.length + 1, -'.json'.length)));
  if (attempts.length === 0) return undefined;
  const attempt = Math.max(...attempts);
  return parseResearchPacket(
    JSON.parse(readFileSync(join(dir, `${fieldHash}-${attempt}.json`), 'utf8')),
  );
}

/**
 * Stored packets a later attempt at the same field replaced: every stored
 * packet for a field except the one adopted, when the adopted one is stored.
 * Verification sets them aside, so a retried field (an audit correction, or
 * a packet left by a crash) is verified on the attempt that replaced them.
 */
function supersededPackets(workspacePath: string, taskId: string): string[] {
  const state = readEvidenceStore(resolve(workspacePath), taskId);
  const superseded: string[] = [];
  for (const fieldId of new Set(state.packets.map((entry) => entry.catalogRowId))) {
    if (fieldId === undefined) continue;
    const stored = state.packets.filter((entry) => entry.catalogRowId === fieldId);
    if (stored.length < 2) continue;
    const adopted = latestPacket(workspacePath, fieldId);
    if (adopted === undefined || !stored.some((entry) => entry.packetId === adopted.packetId)) {
      continue;
    }
    superseded.push(
      ...stored.filter((entry) => entry.packetId !== adopted.packetId).map((e) => e.packetId),
    );
  }
  return superseded.sort();
}

/**
 * Which stored fact ids belong to the adopted packet: the ids its ingested
 * record carries, or, when that record is not in the store, ids scoped to
 * its packet id the way ingestion scopes them.
 */
function adoptedFactIds(
  state: ReturnType<typeof readEvidenceStore>,
  packet: ResearchPacket,
): (factId: string) => boolean {
  const stored = state.packets.find((entry) => entry.packetId === packet.packetId);
  if (stored !== undefined) {
    const ids = new Set(stored.proposedFacts.map((fact) => fact.factId));
    return (factId) => ids.has(factId);
  }
  const suffix = `@${packet.packetId.slice(0, 64)}`;
  return (factId) => factId.endsWith(suffix);
}

/**
 * The typed values verification checks the run's claims against (PB-073):
 * those of every completed field that compiles, by the same rule the result
 * uses. Before any field is completed there are none.
 */
function verificationTypedValues(workspacePath: string, taskId: string): TypedValueMapping[] {
  if (!existsSync(join(resolve(workspacePath), 'coverage/field-coverage.json'))) return [];
  return compilePreparedInput(workspacePath, taskId).verificationMappings;
}

/**
 * Store the values code computes from the adopted packets' cited inputs
 * (lead-derivations.ts), so verification can re-derive them. Idempotent:
 * each computed item's ID is a function of its inputs, and only items the
 * store does not hold are written.
 */
function storeLeadDerivations(workspacePath: string, taskId: string): void {
  if (!existsSync(join(resolve(workspacePath), 'coverage/field-coverage.json'))) return;
  const pending = compilePreparedInput(workspacePath, taskId).unstoredDerivations;
  if (pending.length === 0) return;
  ingestResearchBatch(workspacePath, taskId, {
    kind: 'stage-proposals',
    proposals: { taskId, evidence: pending },
  });
}

/** The saved claim-verification record at a workspace-relative path. */
function readVerificationRecord(
  workspacePath: string,
  relativePath: string | undefined,
): ClaimVerificationRecord | undefined {
  if (relativePath === undefined) return undefined;
  return parseClaimVerificationRecord(readArtifactJson(workspacePath, relativePath));
}

/**
 * The result's summary: what compiled, and every requested field the result
 * leaves out with the reason (PB-070: a partial result states its gaps).
 * Sources a person supplied by hand are named (PB-076).
 */
function resultSummary(
  taskId: string,
  compiled: number,
  statuses: number,
  uncompiled: readonly UncompiledField[],
  notCompleted: readonly string[],
  suppliedByHand: readonly { displayName: string; url: string; by: string }[],
  budgetExhausted: boolean,
): string {
  // A partial result from a budget stop says so (code review fix): its
  // missing fields were cut off by the budget, not judged unanswerable.
  const notCompletedReason = budgetExhausted
    ? 'the run budget ran out before this field was completed'
    : 'the run did not complete this field';
  const parts = [
    `Lead research run over task ${taskId}: ${compiled} field(s) published from the packets ` +
      'the Workspace Lead accepted and ingested, each value typed in code. A field is ' +
      'published only when the final claim verification verified it: the support reviewer ' +
      'confirmed the cited passages, or code re-derived a computed value from verified ' +
      'inputs. A field whose verdict was anything else is remaining, with the verdict as ' +
      'its reason, including one left unverifiable because the support review did not run ' +
      '(no reviewer, a failed review call, or the run budget refused it).',
  ];
  if (statuses > 0) {
    parts.push(
      `${statuses} field(s) carry an explicit status the specialist recorded (not found, ` +
        'unavailable, not applicable, or requires a document), with its sources and notes.',
    );
  }
  if (uncompiled.length > 0 || notCompleted.length > 0) {
    parts.push(
      `${uncompiled.length + notCompleted.length} requested field(s) are remaining:`,
      ...uncompiled.map((entry) => `${entry.fieldId}: ${entry.reason}.`),
      ...notCompleted.map((fieldId) => `${fieldId}: ${notCompletedReason}.`),
    );
  }
  if (suppliedByHand.length > 0) {
    parts.push(
      'Sources supplied by hand:',
      ...suppliedByHand.map(
        (source) => `"${source.displayName}" (${source.url}), supplied by hand by ${source.by}.`,
      ),
    );
  }
  return parts.join(' ');
}

/** The sha256 of the captured-source manifest's bytes, or undefined when the
 * task has captured nothing. Extraction is re-run when it changes. */
function capturedManifestHash(workspacePath: string): string | undefined {
  const path = join(resolve(workspacePath), CAPTURED_MANIFEST_PATH);
  if (!existsSync(path)) return undefined;
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** What a support reviewer reports it has spent (ClaudeSupportReviewer's
 * `spending`), or undefined when it reports nothing. */
interface ReviewSpending {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  incomplete: boolean;
}

function reviewSpending(reviewer: PassageSupportReviewer | undefined): ReviewSpending | undefined {
  if (reviewer === undefined || !('spending' in reviewer)) return undefined;
  const spending: unknown = (reviewer as { spending?: unknown }).spending;
  if (typeof spending !== 'object' || spending === null) return undefined;
  const fields = spending as Record<string, unknown>;
  const count = (value: unknown): number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
  return {
    requests: count(fields['requests']),
    inputTokens: count(fields['inputTokens']),
    outputTokens: count(fields['outputTokens']),
    estimatedCostUsd: count(fields['estimatedCostUsd']),
    incomplete: fields['incomplete'] === true,
  };
}

/** The final review's spend, measured around the final verification. */
interface FinalReviewSpend {
  /** Support-review requests the final verification sent. */
  requests: number;
  /** What they used: tokens, cost, and time. */
  delta: UsageTotals;
  /** The run budget's state after the review, when the review charged the
   * run's one budget (PB-069); absent when the reviewer's own `spending`
   * is the only record, and the plan is charged with `delta`. */
  budget?: BudgetResumeState;
  /** The reviewer counted a reservation for a call with no reported usage. */
  incomplete?: boolean;
}

/**
 * Save the final review's spend into the Lead plan, as one plan revision with
 * a history entry (code review fix). The plan's budget is what the plan
 * reports the run spent and what a resumed run continues, but only Lead
 * steps saved it — the final verification's support review runs after the
 * last step, so its tokens and cost reached the run budget in memory (and its
 * requests the ledger) but never the plan. A resumed run then started from
 * totals without the review, and could spend that much again under the same
 * ceiling.
 */
function recordFinalReviewSpend(
  workspacePath: string,
  spend: FinalReviewSpend,
  now: () => Date,
): void {
  if (spend.requests <= 0) return;
  const plan = readLeadPlan(workspacePath);
  if (plan === undefined) return;
  let budget = spend.budget;
  if (budget === undefined) {
    // No run budget: charged the way a launch's usage is, so a crossed limit
    // is recorded as the run's exhaustion, as it would be for a launch.
    const saved = plan.budget;
    const controller = new BudgetController(plan.limits, {
      now,
      resumeFrom:
        saved.exhaustion === undefined
          ? { totals: saved.totals }
          : { totals: saved.totals, exhaustion: saved.exhaustion },
    });
    try {
      controller.record(spend.delta);
    } catch (cause) {
      if (!(cause instanceof BudgetError) || cause.kind !== 'budget-exceeded') throw cause;
    }
    budget = controller.resumeState();
  }
  const { delta } = spend;
  const lock = acquireLeadLock(workspacePath, now);
  if (!lock.ok) throw new LeadRunError(`cannot save the final review's spend: ${lock.message}`);
  try {
    const revision = plan.revision + 1;
    saveLeadPlan(
      workspacePath,
      LeadPlan.parse({
        ...plan,
        budget,
        revision,
        history: [
          ...plan.history,
          {
            revision,
            at: now().toISOString(),
            reason: "the final verification's support review was charged to the run budget",
            changes: [
              `support review: ${spend.requests} request(s), ${delta.inputTokens} input and ` +
                `${delta.outputTokens} output tokens, $${delta.estimatedCostUsd.toFixed(6)}` +
                (spend.incomplete === true
                  ? ' (reservations counted where the provider reported no usage)'
                  : ''),
            ],
          },
        ],
      }),
    );
  } finally {
    lock.release();
  }
}

/** Drive Lead steps until the plan is done or the one run budget is spent. */
export async function runLeadResearch(
  workspacePath: string,
  options: LeadResearchOptions,
): Promise<LeadResearchResult> {
  assertLeadOwnsCoverage(workspacePath);
  if (
    options.runBudget !== undefined &&
    JSON.stringify(options.runBudget.limits) !== JSON.stringify(options.budgetLimits)
  ) {
    throw new LeadRunError(
      'the run budget was built from different limits than budgetLimits; nothing was run',
      'configuration',
    );
  }
  // A resumed drive continues the SAME budget. Persisted exhaustion is
  // cleared ONLY when the caller's new limits differ AND the spent totals
  // fit within them — the new authorization actually pays for the
  // continuation. Resuming with identical limits keeps the exhaustion (the
  // run stops cleanly again); limits that do not cover the totals refuse.
  const existing = loadLeadState(workspacePath);
  if (existing.ok && existing.state.plan !== undefined) {
    const plan = existing.state.plan;
    const limitsChanged = JSON.stringify(plan.limits) !== JSON.stringify(options.budgetLimits);
    if (limitsChanged) {
      const totals = plan.budget.totals;
      const fits =
        totals.researchRounds <= options.budgetLimits.maxResearchRounds &&
        totals.inputTokens <= options.budgetLimits.maxTokens &&
        totals.outputTokens <= options.budgetLimits.maxTokens &&
        totals.toolCalls <= options.budgetLimits.maxToolCalls &&
        totals.elapsedMs <= options.budgetLimits.maxElapsedMs &&
        totals.estimatedCostUsd <= options.budgetLimits.maxEstimatedCostUsd;
      if (!fits) {
        throw new LeadRunError(
          "the caller's run budget does not cover the totals already spent; " +
            'nothing was run — raise the limits above the spent totals to continue',
        );
      }
      const next = {
        ...plan,
        limits: options.budgetLimits,
        budget: { totals: plan.budget.totals },
        revision: plan.revision + 1,
        history: [
          ...plan.history,
          {
            revision: plan.revision + 1,
            at: (options.now ?? (() => new Date()))().toISOString(),
            reason: 'the caller set the run budget for this drive',
            changes: ['limits replaced; persisted exhaustion cleared by the raised run budget'],
          },
        ],
      };
      saveLeadPlan(workspacePath, LeadPlan.parse(next));
    }
  }
  // A resumed run picks up the fields an earlier run stopped on: those its
  // own caps left unresearched, and those whose finding did not compile.
  const resumed = reopenStoppedFields(workspacePath, options.now);
  // PB-069: the one run budget continues the plan's totals and the ledger's
  // request counters, so a resumed run spends from the same allowance.
  const runBudget = options.runBudget;
  if (runBudget !== undefined) {
    const reloaded = loadLeadState(workspacePath);
    const saved = reloaded.ok ? reloaded.state.plan?.budget : undefined;
    runBudget.resume(
      saved === undefined
        ? undefined
        : saved.exhaustion === undefined
          ? { totals: saved.totals }
          : { totals: saved.totals, exhaustion: saved.exhaustion },
      readLeadRunLedger(workspacePath, options.taskId),
    );
  }
  const saveLedger = (): void => {
    if (runBudget !== undefined) {
      saveLeadRunLedger(workspacePath, options.taskId, runBudget.snapshot().counters);
    }
  };

  // Extraction up front (with captured sources when the task has them), and
  // again whenever a round captured something new (PB-069), so a source an
  // agent saved is extracted before that round's claims are verified.
  let extractedFor = capturedManifestHash(workspacePath);
  let extractionPath = (
    await extractWorkspaceDocuments(
      workspacePath,
      options.taskId,
      options.inputBundleRoot,
      extractedFor !== undefined ? { capturedManifestPath: CAPTURED_MANIFEST_PATH } : {},
    )
  ).relativePath;
  const reextractIfCaptured = async (): Promise<void> => {
    const now = capturedManifestHash(workspacePath);
    if (now === undefined || now === extractedFor) return;
    extractionPath = (
      await extractWorkspaceDocuments(workspacePath, options.taskId, options.inputBundleRoot, {
        capturedManifestPath: CAPTURED_MANIFEST_PATH,
      })
    ).relativePath;
    extractedFor = now;
  };
  /** Ingest the saved packets and verify against the current extraction.
   * Rounds verify without the reviewer; only the final verification uses
   * it (PB-069), so no claim's review is paid for twice. */
  const ingestAndVerify = async (withReviewer: boolean): Promise<void> => {
    await reextractIfCaptured();
    const ingested = readSavedPacketsAndIngest(workspacePath, options.taskId);
    if (ingested.batchId !== '') ingestionBatchId = ingested.batchId;
    // Values code computes from the adopted packets' cited inputs are
    // stored before verification, so it can re-derive them.
    storeLeadDerivations(workspacePath, options.taskId);
    const reviewer = withReviewer ? options.supportReviewer : undefined;
    // PB-073: the verifier gets what the evaluation runner gives it: the
    // typed values of the findings compiled so far, the re-deriver for
    // values computed in code, and a saved-record reader when the caller
    // injected one.
    const typedValueMappings = verificationTypedValues(workspacePath, options.taskId);
    // Packets a retry replaced are set aside, so the field is verified on
    // the attempt the result compiles from.
    const supersededPacketIds = supersededPackets(workspacePath, options.taskId);
    const verification = verifyTaskClaims(workspacePath, {
      taskId: options.taskId,
      extractionPath,
      ...(reviewer !== undefined ? { reviewer } : {}),
      ...(typedValueMappings.length > 0 ? { typedValueMappings } : {}),
      ...(options.recordReader !== undefined ? { recordReader: options.recordReader } : {}),
      rederiver: leadRederiver(),
      ...(supersededPacketIds.length > 0 ? { supersededPacketIds } : {}),
      verifiedOn: options.verifiedOn,
    });
    verificationPath = verification.recordRelativePath;
    if (withReviewer) finalVerificationReviewed = reviewer !== undefined;
  };

  let steps = 0;
  let lastRound = 0;
  let lastSummary: LeadStepSummary | undefined;
  let ingestionBatchId: string | undefined;
  let verificationPath: string | undefined;
  let finalVerificationReviewed = false;
  let stopReason: string | undefined;
  let outcome: LeadResearchOutcome;
  for (;;) {
    if (options.signal?.aborted) {
      outcome = 'interrupted';
      stopReason = 'interrupted between steps';
      break;
    }
    // PB-069: stop before a launch the run cannot pay for (the review
    // holdback stays for the final verification).
    if (options.canAffordLaunch !== undefined && !options.canAffordLaunch()) {
      outcome = 'budget-exhausted';
      stopReason = 'the run budget cannot pay for another launch';
      finalizeFieldCoverage(workspacePath);
      break;
    }
    const step = await runLeadStep(workspacePath, options.runtime, {
      limits: options.budgetLimits,
      ...(options.dispatch !== undefined ? { dispatch: options.dispatch } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.runId !== undefined ? { runId: options.runId } : {}),
      ...(options.diagnostics !== undefined ? { diagnostics: options.diagnostics } : {}),
      ...(runBudget !== undefined ? { sharedBudget: runBudget.budget } : {}),
      ...(options.refusals !== undefined ? { refusals: options.refusals } : {}),
    });
    saveLedger();
    if (!step.ok) {
      const configuration = step.errors.filter((issue) => issue.code === 'configuration');
      if (configuration.length > 0) {
        // A wiring error is not a spent budget (PB-069): no step is counted
        // and the run stops naming the reason.
        throw new LeadRunError(
          `the run is mis-configured and stopped: ${configuration
            .map((issue) => issue.message)
            .join('; ')}`,
          'configuration',
        );
      }
      throw new LeadRunError(
        `the Lead step failed: ${step.errors.map((issue) => `${issue.code}: ${issue.message}`).join('; ')}`,
      );
    }
    steps += 1;
    lastSummary = step.summary;
    if (step.summary.done) {
      outcome = step.summary.outcome === 'finished' ? 'finished' : 'budget-exhausted';
      stopReason =
        step.summary.outcome === 'finished'
          ? 'every step is done or dropped'
          : 'a budget limit stopped the run';
      break;
    }
    // After each round: ingestion and verification against this run's
    // extraction, without the reviewer. Coverage FINALIZATION belongs only
    // to the end of the run — finalizing mid-run would mark
    // not-yet-delegated fields remaining and stop the research.
    if (step.summary.round !== lastRound) {
      lastRound = step.summary.round;
      await ingestAndVerify(false);
    }
    // The launch-count cap (callers without a run budget): each step is one
    // launch, and the driver refuses to spend beyond it (PB-066 review).
    if (
      runBudget === undefined &&
      options.maxRequests !== undefined &&
      steps >= options.maxRequests
    ) {
      outcome = 'budget-exhausted';
      stopReason = `the request cap of ${options.maxRequests} launches was reached`;
      finalizeFieldCoverage(workspacePath);
      break;
    }
    // The run's request cap (model requests, PB-069).
    if (runBudget !== undefined && runBudget.requestsLeft() < 1) {
      outcome = 'budget-exhausted';
      stopReason = `the authorization's ${runBudget.maxRequests} model requests are spent`;
      finalizeFieldCoverage(workspacePath);
      break;
    }
  }
  lastRound = lastSummary?.round ?? lastRound;
  // The final verification, for every way a run ends: with the reviewer,
  // except after an interrupt (Ctrl+C means stop spending).
  // The final review's spend is measured around it and saved into the plan
  // (code review fix): from the run budget when the review charged it, from
  // the reviewer's own `spending` otherwise.
  const budgetBefore = runBudget?.snapshot();
  const reviewerBefore = reviewSpending(options.supportReviewer);
  const reviewStartedAt = Date.now();
  await ingestAndVerify(outcome !== 'interrupted');
  saveLedger();
  if (runBudget !== undefined && budgetBefore !== undefined) {
    const after = runBudget.snapshot();
    recordFinalReviewSpend(
      workspacePath,
      {
        requests: after.counters.reviewRequests - budgetBefore.counters.reviewRequests,
        delta: {
          inputTokens: after.totals.inputTokens - budgetBefore.totals.inputTokens,
          outputTokens: after.totals.outputTokens - budgetBefore.totals.outputTokens,
          toolCalls: after.totals.toolCalls - budgetBefore.totals.toolCalls,
          elapsedMs: after.totals.elapsedMs - budgetBefore.totals.elapsedMs,
          estimatedCostUsd:
            Math.round(
              (after.totals.estimatedCostUsd - budgetBefore.totals.estimatedCostUsd) * 1e6,
            ) / 1e6,
        },
        budget: runBudget.budget.resumeState(),
      },
      options.now ?? (() => new Date()),
    );
  } else if (reviewerBefore !== undefined) {
    const after = reviewSpending(options.supportReviewer);
    if (after !== undefined) {
      recordFinalReviewSpend(
        workspacePath,
        {
          requests: after.requests - reviewerBefore.requests,
          delta: {
            inputTokens: Math.max(0, after.inputTokens - reviewerBefore.inputTokens),
            outputTokens: Math.max(0, after.outputTokens - reviewerBefore.outputTokens),
            toolCalls: 0,
            elapsedMs: Math.max(0, Date.now() - reviewStartedAt),
            estimatedCostUsd:
              Math.round(
                Math.max(0, after.estimatedCostUsd - reviewerBefore.estimatedCostUsd) * 1e6,
              ) / 1e6,
          },
          incomplete: after.incomplete,
        },
        options.now ?? (() => new Date()),
      );
    }
  }
  if (lastSummary?.done === true) {
    // End of the run: unfinished fields become remaining (the run's own
    // finality), and the findings are checked against the request.
    finalizeFieldCoverage(workspacePath);
  }
  let researchResultPath: string | undefined;
  let compilationLimitations: string[] | undefined;
  // A budget-exhausted run saves what compiled too (code review fix): its
  // coverage is finalized like a finished run's, so fields that completed
  // and compiled before the budget ran out are kept, not lost, and the rest
  // are reported remaining. An interrupted run saves nothing: Ctrl+C means
  // stop, and its coverage is not finalized.
  if (outcome === 'finished' || outcome === 'budget-exhausted') {
    const compiledRun = compilePreparedInput(workspacePath, options.taskId);
    // The verification gate: only what the final verification verified is
    // published; every other compiled field is held back with its verdict.
    // Limitation statuses claim no value and are published beside it.
    const gate = gateOnVerification(
      compiledRun.compiled,
      readVerificationRecord(workspacePath, verificationPath),
    );
    const order = new Map(
      readTaskContext(workspacePath, options.taskId).request.requestedFieldIds.map(
        (fieldId, index) => [fieldId, index] as const,
      ),
    );
    const preparedInput = {
      patchId: compiledRun.patchId,
      decisions: [
        ...gate.published.map((entry) => entry.decision),
        ...compiledRun.statusFindings.map((entry) => entry.decision),
      ],
      uncompiled: [...compiledRun.uncompiled, ...gate.held].sort(
        (a, b) => (order.get(a.fieldId) ?? 0) - (order.get(b.fieldId) ?? 0),
      ),
    };
    // PB-070 decision: save what compiled and verified. A completed field
    // that could not be compiled or published becomes remaining in coverage
    // (the export requires every completed field to carry a finding), and
    // the result's summary and the receipt state each such field with its
    // reason. A resumed run reopens it (reopenStoppedFields), so it can be
    // researched again.
    if (preparedInput.uncompiled.length > 0) {
      reopenFields(
        workspacePath,
        preparedInput.uncompiled.map((entry) => entry.fieldId),
      );
      finalizeFieldCoverage(workspacePath);
      compilationLimitations = preparedInput.uncompiled.map(
        (entry) => `${entry.fieldId}: ${entry.reason}`,
      );
    }
    if (preparedInput.decisions.length > 0) {
      const compiledIds = new Set(
        (preparedInput.decisions as { finding: { fieldId: string } }[]).map(
          (decision) => decision.finding.fieldId,
        ),
      );
      const uncompiledIds = new Set(preparedInput.uncompiled.map((entry) => entry.fieldId));
      const { request } = readTaskContext(workspacePath, options.taskId);
      const notCompleted = request.requestedFieldIds.filter(
        (fieldId) => !compiledIds.has(fieldId) && !uncompiledIds.has(fieldId),
      );
      // PB-076: the result names the sources a person supplied by hand.
      const suppliedByHand = readCapturedManifest(resolve(workspacePath), options.taskId)
        .entries.filter(isSuppliedByHand)
        .map((entry) => ({
          displayName: entry.displayName,
          url: entry.finalUrl,
          by: entry.supplied!.by,
        }));
      const prepared = prepareEvidenceOutput(workspacePath, options.taskId, {
        patchId: preparedInput.patchId,
        decisions: preparedInput.decisions,
      });
      const saved = saveResearchResult(workspacePath, {
        taskId: options.taskId,
        summary: resultSummary(
          options.taskId,
          (preparedInput.decisions as { finding: { status: string } }[]).filter(
            (decision) => decision.finding.status === 'evidenced',
          ).length,
          (preparedInput.decisions as { finding: { status: string } }[]).filter(
            (decision) => decision.finding.status !== 'evidenced',
          ).length,
          preparedInput.uncompiled,
          notCompleted,
          suppliedByHand,
          outcome === 'budget-exhausted',
        ),
        dossierPatches: prepared.dossierPatches,
        supportingPaths: [...new Set([...prepared.supportingPaths, extractionPath])],
      });
      researchResultPath = saved.relativePath;
    } else {
      compilationLimitations = [
        ...(compilationLimitations ?? []),
        'no packet compiled into a finding; no research result was saved',
      ];
    }
  }
  // Coverage as it stands on disk at the end, after any finalization
  // (PB-069: the receipt reported the last step's count, before it).
  const coverage: Record<CoverageState, number> = {
    pending: 0,
    assigned: 0,
    attempted: 0,
    completed: 0,
    remaining: 0,
  };
  if (lastSummary !== undefined) {
    for (const record of readFieldCoverage(workspacePath).records) coverage[record.state] += 1;
  }
  // PB-076: every refused fetch, and the fields still waiting on a
  // hand-supplied document, ride on the result (and so into the receipt).
  let refusedFetches: RefusedFetchRecord[] | undefined;
  let waitingOnDocument: WaitingOnDocument[] | undefined;
  if (existsSync(join(resolve(workspacePath), REFUSED_FETCHES_PATH))) {
    const entries = readRefusedFetches(workspacePath, options.taskId).entries;
    if (entries.length > 0) {
      refusedFetches = entries;
      const coveragePath = join(resolve(workspacePath), 'coverage/field-coverage.json');
      const coverageNow = existsSync(coveragePath) ? readFieldCoverage(workspacePath) : undefined;
      waitingOnDocument = waitingOnDocumentFields(entries).filter((waiting) => {
        const record = coverageNow?.records.find(
          (candidate) => candidate.fieldId === waiting.fieldId,
        );
        return (
          record === undefined ||
          record.state !== 'completed' ||
          record.findingStatus === 'requires-document'
        );
      });
      if (waitingOnDocument.length === 0) waitingOnDocument = undefined;
    }
  }
  return {
    outcome,
    steps,
    rounds: lastRound,
    coverage,
    stopReason,
    finalVerificationReviewed,
    extractionPath,
    ...(researchResultPath !== undefined ? { researchResultPath } : {}),
    ...(verificationPath !== undefined ? { verificationPath } : {}),
    ...(ingestionBatchId !== undefined ? { ingestionBatchId } : {}),
    ...(compilationLimitations !== undefined ? { compilationLimitations } : {}),
    ...(refusedFetches !== undefined ? { refusedFetches } : {}),
    ...(waitingOnDocument !== undefined ? { waitingOnDocument } : {}),
    ...(resumed.length > 0 ? { reopenedFieldIds: resumed } : {}),
  };
}
