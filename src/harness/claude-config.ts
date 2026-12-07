import { z } from 'zod';

/** Standard, first-party USD / million tokens; checked 2026-10-26.
 * https://platform.claude.com/docs/en/about-claude/pricing
 * No batch, regional, fast-mode, server-tool, or caching features are requested.
 */
export const CLAUDE_MODELS = {
  'claude-sonnet-5-5': { input: 2, output: 10 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5 },
} as const;
export const ClaudeModel = z.enum(['claude-sonnet-5-5', 'claude-haiku-5-5']);
export type ClaudeModel = z.infer<typeof ClaudeModel>;

export const ClaudeConfig = z.strictObject({
  defaultModel: ClaudeModel.default('claude-sonnet-5-5'),
  // Role names are checked against runtime permissions before sending a request.
  roleModels: z.record(z.string().min(1), ClaudeModel).default({}),
  // 48 KB: the Lead's launches need room for several tool replies (see
  // LEAD_RUNTIME); every other caller keeps its own, smaller cap.
  maxInputBytes: z.number().int().positive().max(49_152).default(16_384),
  // The upper bound fits the largest Sanger synthesis reply (standards.allowed_uses,
  // about 6,900 tokens) with room for thinking, and stays a non-streaming size.
  maxOutputTokens: z.number().int().positive().max(16_384).default(2048),
  // 300 s: a Lead launch of up to five turns, each up to 4,096 output
  // tokens, plus the bounded retry of a transient refusal (claude-retry.ts).
  maxElapsedMs: z.number().int().positive().max(300_000).default(30_000),
  maxRequestCostUsd: z.number().positive().max(1).default(1),
  maxTotalCostUsd: z.number().positive().max(5).default(5),
  /** The request maximum for a full Sanger research run (LEAD_RUN_CEILING):
   * PB-072 set 160 from an estimate of three turns a launch; measured runs
   * used more and stopped on requests at half the dollar ceiling, so 240. */
  maxRequests: z.number().int().positive().max(240).default(1),
});
export type ClaudeConfig = z.infer<typeof ClaudeConfig>;

/** Credentials are deliberately separate from serializable configuration. */
export function claudeConfigFromEnv(env: NodeJS.ProcessEnv): ClaudeConfig {
  return ClaudeConfig.parse({
    ...(env['CLAUDE_MODEL'] ? { defaultModel: env['CLAUDE_MODEL'] } : {}),
    ...(env['CLAUDE_ROLE_MODELS']
      ? { roleModels: JSON.parse(env['CLAUDE_ROLE_MODELS']) as unknown }
      : {}),
  });
}

export function claudeCostUsd(
  model: ClaudeModel,
  inputTokens: number,
  outputTokens: number,
): number {
  const price = CLAUDE_MODELS[model];
  return (inputTokens * price.input + outputTokens * price.output) / 1_000_000;
}

/** The token counts a request reserves before it is sent: one input token per
 * UTF-8 byte plus 1024 framing tokens, doubled (which also covers 1h cache-write
 * pricing), and the full output cap (output includes thinking tokens). These are
 * the counts charged to a run budget when the provider reports no usage.
 */
export function claudeReservedTokens(
  systemPrompt: string,
  task: string,
  maxOutputTokens: number,
): { inputTokens: number; outputTokens: number } {
  return {
    inputTokens: 2 * (Buffer.byteLength(systemPrompt + task, 'utf8') + 1024),
    outputTokens: maxOutputTokens,
  };
}

/** Conservative text-only estimate, NOT a provider token count or account spending cap. */
export function claudeRequestEstimate(
  model: ClaudeModel,
  systemPrompt: string,
  task: string,
  maxOutputTokens: number,
): number {
  const reserved = claudeReservedTokens(systemPrompt, task, maxOutputTokens);
  return claudeCostUsd(model, reserved.inputTokens, reserved.outputTokens);
}
