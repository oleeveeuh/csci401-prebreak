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
  maxInputBytes: z.number().int().positive().max(32_768).default(16_384),
  maxOutputTokens: z.number().int().positive().max(4096).default(2048),
  maxElapsedMs: z.number().int().positive().max(120_000).default(30_000),
  maxRequestCostUsd: z.number().positive().max(1).default(1),
  maxTotalCostUsd: z.number().positive().max(5).default(5),
  maxRequests: z.number().int().positive().max(100).default(1),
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

/** Conservative text-only estimate, NOT a provider token count or account spending cap.
 * Reserve one token per UTF-8 byte plus 1024 framing tokens, at twice the input
 * rate (also covers 1h cache-write pricing). Output includes thinking tokens.
 */
export function claudeRequestEstimate(
  model: ClaudeModel,
  systemPrompt: string,
  task: string,
  maxOutputTokens: number,
): number {
  return claudeCostUsd(
    model,
    2 * (Buffer.byteLength(systemPrompt + task, 'utf8') + 1024),
    maxOutputTokens,
  );
}
