/**
 * Harness profile configuration: everything the adapter needs to boot a
 * DeepSeek Harness runtime pinned to this project's conventions.
 *
 * The shipped `sdk` profile (JSON-RPC over stdio, backed by dsh-base) is the
 * supported embedding surface for @deepseek-ai/dsh 0.1.5-rc.2. Filesystem
 * permissions are pinned to `workspace-write` here; anything stricter or
 * looser is an explicit caller decision recorded in run metadata.
 */
import { z } from 'zod';

/** Exact harness version this repository is pinned to. */
export const HARNESS_PACKAGE_NAME = '@deepseek-ai/dsh' as const;
export const HARNESS_PINNED_VERSION = '0.1.5-rc.2' as const;

/** Minimum Node.js version required by this repository (and by the harness). */
export const MINIMUM_NODE_VERSION = '22.19.0' as const;

/** Filesystem permission modes the harness ships. */
export const PermissionMode = z.enum(['read-only', 'workspace-write', 'danger-full-access']);
export type PermissionMode = z.infer<typeof PermissionMode>;

/** The profile this repository uses for embedded runs. */
export const HARNESS_PROFILE = 'sdk' as const;

export const HarnessProfileConfig = z.strictObject({
  /** DSH_HOME for the runtime. When omitted, the adapter creates a disposable home. */
  dshHome: z.string().min(1).optional(),
  /** Workspace root recorded on every session; agents' file access is confined here. */
  workspaceRoot: z.string().min(1),
  /** Filesystem permission mode. Defaults to the least-surprising safe value. */
  permissionMode: PermissionMode.default('workspace-write'),
  /** Provider route. */
  provider: z.string().min(1).default('deepseek-official'),
  /** Model id. */
  model: z.string().min(1).default('deepseek-v4-flash'),
  /** Per-request output token cap inherited by child agents. */
  maxOutputTokens: z.number().int().positive().optional(),
  /** Model credential; never logged, passed only to the child environment. */
  apiKey: z.string().min(1).optional(),
  /** Initialize handshake timeout in ms. */
  initializeTimeoutMs: z.number().int().positive().default(20_000),
});
export type HarnessProfileConfig = z.infer<typeof HarnessProfileConfig>;
/** Raw caller-supplied config before defaults are applied. */
export type HarnessProfileConfigInput = z.input<typeof HarnessProfileConfig>;

/**
 * Child environment allowlist. The adapter replaces the child environment
 * instead of inheriting it, so secrets and unrelated machine state do not
 * leak into agent-visible shells.
 */
const CHILD_ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'LANG',
  'LC_ALL',
  'TERM',
  'TMPDIR',
  'SHELL',
  'USER',
  // DeepSeek model credential and endpoint override.
  'DEEPSEEK_API_KEY',
  'DEEPSEEK_BASE_URL',
  // Anthropic credential for the llm-pi-ai 'anthropic' route (see
  // anthropic-route-patch.ts). The route is only selected when a caller
  // overrides provider/model; absent from the parent env it is simply not
  // passed on.
  'ANTHROPIC_API_KEY',
] as const;

/**
 * Build the exact child environment for a runtime launch: an allowlisted
 * parent env plus the config-derived DSH_* values.
 * @param config validated profile config.
 * @param parentEnv the parent process environment (defaults to process.env).
 */
export function buildChildEnv(
  config: HarnessProfileConfig,
  parentEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = {};
  for (const key of CHILD_ENV_ALLOWLIST) {
    // The Anthropic credential rides only with runs that select the
    // Anthropic route; DeepSeek-only runs never see it.
    if (key === 'ANTHROPIC_API_KEY' && config.provider !== 'anthropic') {
      continue;
    }
    const value = parentEnv[key];
    if (value !== undefined) {
      child[key] = value;
    }
  }
  // Pin the sandbox explicitly rather than trusting ambient configuration.
  child['DSH_PERMISSION_MODE'] = config.permissionMode;
  if (config.dshHome !== undefined) {
    child['DSH_HOME'] = config.dshHome;
  }
  // Provider-aware credential routing: the caller's model credential is
  // delivered to the slot the selected route reads. A DeepSeek-route run
  // keeps the old semantics (config credential replaces, no config
  // credential removes the ambient one); an Anthropic-route run never
  // touches DEEPSEEK_API_KEY, so web search keeps working when both keys
  // are present.
  if (config.provider === 'anthropic') {
    if (config.apiKey !== undefined) {
      child['ANTHROPIC_API_KEY'] = config.apiKey;
    }
  } else if (config.apiKey !== undefined) {
    child['DEEPSEEK_API_KEY'] = config.apiKey;
  } else {
    delete child['DEEPSEEK_API_KEY'];
  }
  return child;
}

/** Error thrown when profile configuration is invalid. */
export class ProfileConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProfileConfigError';
  }
}

/**
 * Validate caller-supplied profile configuration.
 * @throws ProfileConfigError with every problem listed.
 */
export function parseProfileConfig(input: unknown): HarnessProfileConfig {
  const result = HarnessProfileConfig.safeParse(input);
  if (!result.success) {
    throw new ProfileConfigError(
      `invalid harness profile configuration: ${result.error.issues
        .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
        .join('; ')}`,
    );
  }
  return result.data;
}
