/**
 * PB-041 phase 2: the model-backed legal and calibration judge.
 *
 * Implements PB-041's `AuditJudge` with one bounded, text-only call per
 * conclusion through an injected PB-045 `HarnessRuntime`
 * (`ClaudeHarnessRuntime` in live use). No tools, no retry, no delegation:
 * the judge sees one conclusion and its cited evidence, nothing else.
 *
 * - The reply must hold one `AuditJudgeOutput` object. A reply that wraps it
 *   in a Markdown fence or a sentence is still a paid, usable answer, so the
 *   text from the first `{` to the last `}` is parsed (as PB-049's support
 *   reviewer does). PB-041 validates it again, and turns any thrown
 *   error or invalid answer into a `judge-failed` escalation, never a pass.
 * - A failure never carries provider text into the review: the error
 *   message is fixed and names only the failure kind.
 * - After a credential failure or a budget refusal the judge sends nothing
 *   further; later conclusions fail at once (and so escalate), marked as
 *   skipped.
 * - Spend is bounded by the runtime: PB-045's request and cost caps and the
 *   PB-014 run budget it was given.
 *
 * The name and version are recorded as the legal-judge reviewer identity in
 * every review this judge produces.
 */
import type { z } from 'zod';
import type { AuditJudge, AuditJudgeRequest } from '../orchestration/entitlement-audit.js';
import { AuditJudgeOutput } from '../orchestration/entitlement-audit.js';

type AuditJudgeOutput = z.output<typeof AuditJudgeOutput>;
import { JUDGE_FINDING_CODES } from '../schemas/entitlement-audit.js';
import { HarnessRuntimeError, type HarnessRuntime } from './types.js';

export const CLAUDE_AUDIT_JUDGE_NAME = 'claude-audit-judge';
export const CLAUDE_AUDIT_JUDGE_VERSION = '2026-11-16';

/**
 * The runtime role the judge's requests are sent as. It must be a role the
 * runtime's permission table knows (`KnownRoles`), or every request is
 * refused before it is sent. `audit` is registered for PB-041's reviewers;
 * the judge asks for no tools within it.
 */
export const AUDIT_JUDGE_ROLE = 'audit';

/** Failure kinds after which no later call in the run can succeed. */
const STOPS_FURTHER_CALLS = new Set(['credential-missing', 'budget-exceeded']);

const CODES = JUDGE_FINDING_CODES.filter((code) => code !== 'judge-failed');

/** The fixed judge role. */
export const AUDIT_JUDGE_SYSTEM_PROMPT = [
  'You are the legal and calibration reviewer for a municipal entitlement research audit.',
  'You receive one audit conclusion and the evidence it cites. Each evidence item has its value, the verbatim passage, the claim-verification verdict, and the source (authority level, publisher, dates, jurisdiction).',
  'Judge only whether this conclusion is sound as written, from what is in front of you. Do not use outside knowledge of the place or its law.',
  'Check:',
  '- authority-level: does it rest on sources of adequate authority for what it says (a primary record or adopted code, not only a secondary or commercial source)?',
  '- effective-date: could the cited sources be out of date for what is claimed, given their dates and the audit date?',
  '- approval-reasoning: does it predict or imply an approval, entitlement, or denial the evidence does not establish?',
  '- environmental-reasoning: does it draw environmental conclusions the evidence does not support?',
  '- fact-inference-boundary: is an inference presented as an observed fact? A conclusion with basis "observed" must state only what the evidence says; one with basis "flagged-judgment" must say what it infers.',
  '- timeline-calibration: does it state or imply timelines the evidence does not support?',
  'Decide exactly one outcome:',
  '- "sound": no problem on these checks.',
  '- "redo": a fixable problem in how the conclusion is written or supported. Give the code, a rationale, and an instruction saying what to change. Use target "research" only when better evidence must be found; otherwise "synthesis".',
  '- "escalate": a problem a person must decide (for example, authority or legal reasoning you cannot settle from this evidence). Give the code and a rationale.',
  `Codes: ${CODES.join(', ')}.`,
  'Reply with ONLY one JSON object and no other text, in one of these shapes:',
  '{"outcome":"sound","rationale":"..."}',
  '{"outcome":"redo","code":"<code>","rationale":"...","target":"synthesis","instruction":"..."}',
  '{"outcome":"escalate","code":"<code>","rationale":"..."}',
].join('\n');

/** The task text for one conclusion: compact JSON, so the boundary is unambiguous. */
export function auditJudgeTask(request: AuditJudgeRequest): string {
  const { conclusion } = request;
  return JSON.stringify({
    auditedOn: request.auditedOn,
    conclusion: {
      section: conclusion.section,
      basis: conclusion.basis,
      statement: conclusion.statement,
      fieldIds: conclusion.fieldIds,
      ...(conclusion.judgmentNote !== undefined ? { judgmentNote: conclusion.judgmentNote } : {}),
    },
    evidence: request.evidence,
  });
}

export interface ClaudeAuditJudgeOptions {
  /** Output cap per call. Default 1024. */
  maxOutputTokens?: number;
  /** Wall-clock cap per call. Default 30 s. */
  maxElapsedMs?: number;
}

/** What one judge instance did, for the run's receipt. */
export interface ClaudeAuditJudgeLedger {
  calls: number;
  failed: number;
  skipped: number;
  stoppedBy: string | null;
}

export class ClaudeAuditJudge implements AuditJudge {
  readonly name = CLAUDE_AUDIT_JUDGE_NAME;
  readonly version = CLAUDE_AUDIT_JUDGE_VERSION;
  readonly ledger: ClaudeAuditJudgeLedger = { calls: 0, failed: 0, skipped: 0, stoppedBy: null };
  private readonly maxOutputTokens: number;
  private readonly maxElapsedMs: number;

  constructor(
    private readonly runtime: HarnessRuntime,
    options: ClaudeAuditJudgeOptions = {},
  ) {
    this.maxOutputTokens = options.maxOutputTokens ?? 1024;
    this.maxElapsedMs = options.maxElapsedMs ?? 30_000;
  }

  async reviewConclusion(request: AuditJudgeRequest): Promise<unknown> {
    if (this.ledger.stoppedBy !== null) {
      this.ledger.skipped += 1;
      throw new Error(`not sent: the judge stopped after ${this.ledger.stoppedBy}`);
    }
    this.ledger.calls += 1;
    let result;
    try {
      result = await this.runtime.launchSubagent({
        role: AUDIT_JUDGE_ROLE,
        systemPrompt: AUDIT_JUDGE_SYSTEM_PROMPT,
        task: auditJudgeTask(request),
        delegationDepth: 1,
        toolAllowlist: [],
        limits: { maxOutputTokens: this.maxOutputTokens, maxElapsedMs: this.maxElapsedMs },
      });
    } catch (error) {
      this.ledger.failed += 1;
      const kind = error instanceof HarnessRuntimeError ? error.kind : 'internal-error';
      if (STOPS_FURTHER_CALLS.has(kind)) this.ledger.stoppedBy = kind;
      // Fixed text only: a runtime message can quote provider output.
      throw new Error(`the judge call failed (${kind})`, { cause: error });
    }
    const verdict = parseVerdict(result.finalText);
    if (verdict === undefined) {
      this.ledger.failed += 1;
      throw new Error('the judge replied, but not with a valid verdict');
    }
    return verdict;
  }
}

/** The verdict object inside a reply, or undefined when there is none. */
export function parseVerdict(text: string): AuditJudgeOutput | undefined {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end < start) return undefined;
  try {
    const parsed = AuditJudgeOutput.safeParse(JSON.parse(text.slice(start, end + 1)));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}
