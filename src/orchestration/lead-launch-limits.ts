/**
 * PB-069: the Lead's per-launch bounds and the cost arithmetic behind them —
 * the one place these numbers live. The dispatcher, the command's runtime,
 * the dry run, and the docs all read them from here.
 *
 * What one turn can reserve. The adapter reserves every Messages request
 * before it is sent (claudeReservedTokens): input tokens are twice the
 * request's UTF-8 bytes plus 1,024, and output is the full max_tokens. A
 * turn's input is capped at LEAD_RUNTIME.maxInputBytes (49,152), so with
 * Sonnet 5.5 ($2 / $10 per million) the most one turn can reserve is
 *
 *   input  2 × (49,152 + 1,024) = 100,352 tokens × $2/M = $0.200704
 *   output 4,096 tokens                    × $10/M      = $0.040960
 *   one turn                                             = $0.241664
 *
 * and one launch (at most LEAD_LAUNCH.maxRequests = 7 turns) can reserve at
 * most 7 × $0.241664 = $1.691648. A support review (2,048 output tokens,
 * 32,768 input bytes) reserves at most $0.135168 + $0.02048 = $0.155648.
 *
 * Every reservation is checked against the run's remaining ceiling before
 * it is sent, and measured usage is recorded after, so a run never spends
 * more than its authorization's ceilingUsd whatever these figures are; they
 * bound how many launches the ceiling can pay for.
 */
import {
  CLAUDE_MODELS,
  claudeCostUsd,
  claudeReservedTokens,
  type ClaudeModel,
} from '../harness/claude-config.js';
import type { SubagentLimits } from '../harness/types.js';

/**
 * PB-072 decision: the ceiling the team accepts for a research run of all 22
 * Sanger site fields, and the adapter's maxima (ClaudeConfig). The
 * arithmetic, also written on the card:
 *
 * - Launches: 22 fields, up to two attempts each, so 22 to 44.
 * - Requests: about 3 turns a launch (ESTIMATED_LAUNCH), so 66 for one
 *   launch per field and 132 if every field needs its second, plus one
 *   review per field (22): 88 typical, 154 at most. Hence 160 at first.
 * - Raised to 240 (Dec 6, 2026): measured full runs research more than
 *   that estimate. The fifth paid Sanger run made 145 requests (138 for
 *   research once the review holdback is kept) and stopped with fields
 *   unresearched at $2.50 of its $5 ceiling. At 240 the dollar ceiling,
 *   not the request count, ends a run.
 * - Dollars: a launch is expected to cost $0.02 to $0.05 and a review about
 *   a cent, so about $0.70 to $2.40 measured. The ceiling counts measured
 *   cost (PB-072), and a launch still needs its own reservation (at most
 *   $0.88) to fit what is left, so $5 leaves room for both.
 * - Reserved at every per-launch cap instead, 44 launches and 22 reviews
 *   would be $42.17; that is why the ceiling no longer counts reservations.
 */
export const LEAD_RUN_CEILING = { ceilingUsd: 5, maxRequests: 240 } as const;

/**
 * What a typical launch is expected to take, for the dry run's estimate
 * only: 3 turns (fetch, read, reply) at the upper end of $0.02 to $0.05.
 * PB-069's arithmetic; no paid run with tool calls has measured it yet.
 */
export const ESTIMATED_LAUNCH = { turns: 3, costUsd: 0.05 } as const;

/** The model a Lead run uses when its authorization names none. */
export const LEAD_DEFAULT_MODEL: ClaudeModel = 'claude-sonnet-5-5';

/** The runtime caps a Lead run's Claude runtime is built with. */
export const LEAD_RUNTIME = {
  /** Every turn, whole conversation included; the adapter's maximum. Was
   * 32,768 (PB-069). At that size a launch had about 14 KB left for tool
   * replies once the first turn and per-turn overhead were counted, and the
   * first paid runs' scouts ran out of room between finding a county map
   * service and reading its query reply. */
  maxInputBytes: 49_152,
  /** Output cap on every turn of a launch. */
  maxOutputTokens: 4_096,
  /** One launch's wall clock (the tool loop's deadline); the adapter's
   * maximum. 300 s: five turns of up to 4,096 output tokens each, at the
   * slow end of generation, plus a retried 429/529 (claude-retry.ts), did
   * not fit 120 s, and a launch now has up to seven turns. It is a ceiling, not a reservation: each launch is
   * lowered to the run's remaining time less the review holdback. */
  maxElapsedMs: 300_000,
} as const;

/**
 * The run's default wall-clock budget, in minutes (`--elapsed-minutes`): 90.
 * The budget counts model request time. At about 3 turns of 10 to 30 s per
 * launch, 22 to 44 launches take 11 to 66 minutes, and 22 reviews a few more;
 * 30 minutes stopped a full Sanger run part-way.
 */
export const LEAD_DEFAULT_ELAPSED_MINUTES = 90;

/** Time held back from research for each final support review: a review
 * call is capped at LEAD_REVIEWER.maxElapsedMs (60 s) but takes seconds. */
export const REVIEW_HOLDBACK_ELAPSED_MS = 15_000;

/**
 * Per-launch loop bounds. Every launch carries all six (the tool loop
 * refuses a launch missing any). Why these values:
 * - maxRequests 7: the first turn, five turns of tool calls, and the reply
 *   with the packet. Was 5: in the fifth to seventh paid Sanger runs and a
 *   retry, the setback and general-plan scouts stopped at 5 every time
 *   (search, fetch the ordinance, read two or three windows of it, reply).
 *   Each turn costs reply room (TURN_OVERHEAD_BYTES): at 7 a launch keeps
 *   about 29.5 KB for tool replies, against about 33 KB at 5.
 * - maxToolCalls 12: a turn may ask for several tools at once, so five turns
 *   still cover a search, a map service, a parcel query, and a layer query.
 * - maxOutputTokens 4,096: a packet with two cited facts is about 1,000
 *   tokens; effort is low, so thinking is short. A reply cut off at the cap
 *   is paid for and refused, so the cap keeps four times that.
 * - maxTotalTokens 210,000: 7 turns × (about 25,000 input tokens at the
 *   49,152-byte cap + 4,096 output), rounded.
 * - maxTotalCostUsd $0.50: a measured-cost stop well above a typical
 *   launch; lowered to what remains of the run ceiling (see launchLimits).
 * - maxElapsedMs 300,000: the adapter's maximum; lowered to the run's
 *   remaining wall clock less the review holdback.
 */
export const LEAD_LAUNCH = {
  maxRequests: 7,
  maxToolCalls: 12,
  maxOutputTokens: LEAD_RUNTIME.maxOutputTokens,
  maxTotalTokens: 210_000,
  maxTotalCostUsd: 0.5,
  maxElapsedMs: LEAD_RUNTIME.maxElapsedMs,
} as const satisfies Required<SubagentLimits>;

/** The support reviewer's caps (as the evaluation runner's, PB-051). */
export const LEAD_REVIEWER = {
  maxOutputTokens: 2_048,
  maxElapsedMs: 60_000,
  maxInputBytes: 32_768,
} as const;

/** The most one Messages request with `inputBytes` of input can reserve. */
export function turnReserveUsd(
  model: ClaudeModel,
  inputBytes: number,
  maxOutputTokens: number,
): number {
  // claudeReservedTokens counts bytes of its text; a string of the given
  // size stands in for the request's system prompt and conversation.
  const reserved = claudeReservedTokens('', 'x'.repeat(Math.max(0, inputBytes)), maxOutputTokens);
  return claudeCostUsd(model, reserved.inputTokens, reserved.outputTokens);
}

/** The most one launch can reserve: every turn at the input cap. */
export function launchReserveUsd(
  model: ClaudeModel,
  limits: { maxRequests: number; maxOutputTokens: number } = LEAD_LAUNCH,
): number {
  return (
    limits.maxRequests * turnReserveUsd(model, LEAD_RUNTIME.maxInputBytes, limits.maxOutputTokens)
  );
}

/** The most one support review can reserve. */
export function reviewReserveUsd(model: ClaudeModel): number {
  return turnReserveUsd(model, LEAD_REVIEWER.maxInputBytes, LEAD_REVIEWER.maxOutputTokens);
}

/**
 * Input bytes a review request is sized at for the holdback: a packet
 * passage is at most 8,192 bytes, plus 4,096 for the claim and the
 * reviewer's instructions. The holdback is a reservation of room, not a
 * cap: a larger review still goes through if the run has room for it.
 */
export const REVIEW_HOLDBACK_INPUT_BYTES = 12_288;

/** What one review is held back at: 2 × (12,288 + 1,024) input tokens and
 * 2,048 output tokens — $0.073728 with Sonnet 5.5. */
export function reviewHoldbackUsd(model: ClaudeModel): number {
  return turnReserveUsd(model, REVIEW_HOLDBACK_INPUT_BYTES, LEAD_REVIEWER.maxOutputTokens);
}

/** Round a dollar figure up to the next cent-hundredth (6 places). */
const usd = (value: number): number => Math.ceil(value * 1e6) / 1e6;

export interface ReservationBound {
  model: ClaudeModel;
  turnUsd: number;
  launchUsd: number;
  reviewUsd: number;
  launches: number;
  reviews: number;
  /** launches × launchUsd + reviews × reviewUsd. */
  fromLimitsUsd: number;
  /** The authorization's ceiling, when one was given. */
  ceilingUsd?: number;
  /** The most the run can reserve: the smaller of the two. */
  boundUsd: number;
}

/**
 * The most a run can reserve: every planned launch and review at its
 * maximum, capped by the authorization's ceiling when one is given.
 */
export function runReservationBound(input: {
  model: ClaudeModel;
  launches: number;
  reviews: number;
  ceilingUsd?: number;
}): ReservationBound {
  const turnUsd = turnReserveUsd(
    input.model,
    LEAD_RUNTIME.maxInputBytes,
    LEAD_LAUNCH.maxOutputTokens,
  );
  const launchUsd = launchReserveUsd(input.model);
  const reviewUsd = reviewReserveUsd(input.model);
  const fromLimitsUsd = usd(input.launches * launchUsd + input.reviews * reviewUsd);
  return {
    model: input.model,
    turnUsd: usd(turnUsd),
    launchUsd: usd(launchUsd),
    reviewUsd: usd(reviewUsd),
    launches: input.launches,
    reviews: input.reviews,
    fromLimitsUsd,
    ...(input.ceilingUsd !== undefined ? { ceilingUsd: input.ceilingUsd } : {}),
    boundUsd:
      input.ceilingUsd === undefined ? fromLimitsUsd : Math.min(fromLimitsUsd, input.ceilingUsd),
  };
}

/**
 * The bounds for the next launch: LEAD_LAUNCH, each lowered to what the run
 * has left. Undefined when the run cannot pay for even one turn — the
 * driver then stops the run as budget-exhausted instead of launching.
 */
export function launchLimits(remaining: {
  /** Dollars the run may still spend on launches (holdback already taken). */
  costUsd: number;
  /** Model requests the run may still send on launches. */
  requests: number;
  elapsedMs: number;
  /** The smallest first turn this launch could reserve. */
  firstTurnUsd: number;
}): Required<SubagentLimits> | undefined {
  const requests = Math.min(LEAD_LAUNCH.maxRequests, Math.floor(remaining.requests));
  const elapsed = Math.min(LEAD_LAUNCH.maxElapsedMs, Math.floor(remaining.elapsedMs));
  const cost = Math.min(LEAD_LAUNCH.maxTotalCostUsd, remaining.costUsd);
  if (requests < 1 || elapsed < 1 || cost < remaining.firstTurnUsd || cost <= 0) return undefined;
  return {
    maxRequests: requests,
    maxToolCalls: LEAD_LAUNCH.maxToolCalls,
    maxOutputTokens: LEAD_LAUNCH.maxOutputTokens,
    maxTotalTokens: LEAD_LAUNCH.maxTotalTokens,
    maxTotalCostUsd: Math.floor(cost * 1e6) / 1e6,
    maxElapsedMs: elapsed,
  };
}

/** The models the arithmetic knows prices for. */
export const LEAD_MODELS = Object.keys(CLAUDE_MODELS) as ClaudeModel[];
