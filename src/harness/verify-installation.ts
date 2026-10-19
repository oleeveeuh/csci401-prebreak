/**
 * Harness installation verification.
 *
 * Reusable, testable checks that the installed DeepSeek Harness matches this
 * repository's pin and actually provides the capabilities the pipeline
 * needs. `scripts/verify-harness.ts` is the command-line wrapper; tests
 * import these functions directly with fake runners.
 *
 * No check here requires model credentials or network access.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import {
  HARNESS_PACKAGE_NAME,
  HARNESS_PINNED_VERSION,
  MINIMUM_NODE_VERSION,
  type PermissionMode,
} from './profile-config.js';
import {
  delegationRowsLeftEnabled,
  HARNESS_DELEGATION_ROWS,
  writeNoDelegationPatch,
} from './no-delegation-patch.js';

/** One verification outcome. */
export interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

/** Result of comparing a dotted version against a minimum. */
export function compareDottedVersions(version: string, minimum: string): number {
  const a = version.split('.').map((n) => Number.parseInt(n, 10));
  const b = minimum.split('.').map((n) => Number.parseInt(n, 10));
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const left = a[i] ?? 0;
    const right = b[i] ?? 0;
    if (left !== right) {
      return left < right ? -1 : 1;
    }
  }
  return 0;
}

/**
 * Verify the running Node.js version. Fails with a clear message when the
 * version is below the repository minimum (which is also the harness
 * minimum, `^22.19.0 || >=24.0.0`).
 */
export function checkNodeVersion(version: string = process.versions.node): CheckResult {
  const ok = compareDottedVersions(version, MINIMUM_NODE_VERSION) >= 0;
  return {
    name: 'node-version',
    ok,
    detail: ok
      ? `Node.js ${version} satisfies >= ${MINIMUM_NODE_VERSION}`
      : `Node.js ${version} is too old: this repository requires >= ${MINIMUM_NODE_VERSION}. ` +
        'Install Node.js 22.19.0 or later and re-run.',
  };
}

/** Resolve the installed harness package version from its manifest. */
export function resolveInstalledHarnessVersion(
  requireFn: NodeRequire = createRequire(import.meta.url),
): { ok: true; version: string } | { ok: false; detail: string } {
  let manifestPath: string;
  try {
    manifestPath = requireFn.resolve(`${HARNESS_PACKAGE_NAME}/package.json`);
  } catch (cause) {
    return {
      ok: false,
      detail:
        `${HARNESS_PACKAGE_NAME} is not installed: ${(cause as Error).message}. ` +
        'Run `pnpm install` and re-run verification.',
    };
  }
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { version?: string };
    return { ok: true, version: manifest.version ?? '' };
  } catch (cause) {
    return {
      ok: false,
      detail: `harness manifest at ${manifestPath} is unreadable: ${(cause as Error).message}`,
    };
  }
}

/** Verify the installed harness version matches the exact pin. */
export function checkHarnessVersion(
  requireFn: NodeRequire = createRequire(import.meta.url),
): CheckResult {
  const resolved = resolveInstalledHarnessVersion(requireFn);
  if (!resolved.ok) {
    return { name: 'harness-version', ok: false, detail: resolved.detail };
  }
  const ok = resolved.version === HARNESS_PINNED_VERSION;
  return {
    name: 'harness-version',
    ok,
    detail: ok
      ? `${HARNESS_PACKAGE_NAME} is exactly ${HARNESS_PINNED_VERSION}`
      : `${HARNESS_PACKAGE_NAME} is ${resolved.version} but this repository pins ` +
        `${HARNESS_PINNED_VERSION} exactly. Run \`pnpm install\` to restore the pin.`,
  };
}

/** Capabilities the pipeline requires, mapped to composed profile row ids. */
export const REQUIRED_CAPABILITIES: ReadonlyArray<{
  capability: string;
  rows: readonly string[];
}> = [
  { capability: 'agent and session support', rows: ['agent', 'session', 'agent-loop'] },
  { capability: 'system prompt construction', rows: ['system-prompt', 'agent-instructions'] },
  { capability: 'workspace file access', rows: ['tool-fs', 'fs-sandbox'] },
  { capability: 'filesystem search', rows: ['tool-fs-search'] },
  { capability: 'web retrieval', rows: ['tool-web'] },
  { capability: 'shell-backed deterministic tools', rows: ['tool-bash', 'bash-sandbox'] },
  { capability: 'task and goal tracking', rows: ['tool-todo', 'goal', 'tool-goal'] },
  { capability: 'subagent delegation', rows: ['subagent', 'tool-subagent'] },
  {
    capability: 'sandbox and filesystem permission controls',
    rows: ['sandbox', 'sandbox-policy', 'permission'],
  },
];

/**
 * Parse the row ids present in a `dsh --profile headless --dump-config`
 * output (top-level `- id: <id>` entries).
 */
export function parseDumpedRowIds(dump: string): Set<string> {
  const ids = new Set<string>();
  for (const line of dump.split('\n')) {
    const match = /^- id: (\S+)/.exec(line);
    if (match !== null) {
      ids.add(match[1] ?? '');
    }
  }
  return ids;
}

/** Verify every required capability row is present in the composed headless profile. */
export function checkCapabilities(dump: string): CheckResult[] {
  const ids = parseDumpedRowIds(dump);
  return REQUIRED_CAPABILITIES.map(({ capability, rows }) => {
    const missing = rows.filter((row) => !ids.has(row));
    return {
      name: `capability:${capability}`,
      ok: missing.length === 0,
      detail:
        missing.length === 0 ? `rows: ${rows.join(', ')}` : `missing rows: ${missing.join(', ')}`,
    };
  });
}

/** Verify the composed sandbox defaults to the expected filesystem permission mode. */
export function checkSandboxMode(dump: string, expected: PermissionMode): CheckResult {
  const ok = dump.includes(`'${expected}'`);
  return {
    name: 'sandbox-mode',
    ok,
    detail: ok
      ? `sandbox policy supports restricting to "${expected}" (DSH_PERMISSION_MODE or default)`
      : `sandbox policy does not reference "${expected}"; expected the harness default ` +
        `workspace-write or an explicit DSH_PERMISSION_MODE="${expected}"`,
  };
}

/** Options for the process-backed checks. */
export interface HarnessProcessOptions {
  /** Absolute path to the harness CLI entry (lib/bin.js). */
  dshBin: string;
  /** DSH_HOME for the spawned process; a disposable home keeps checks hermetic. */
  dshHome: string;
  /** Child environment; defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** Timeout for each spawned check in ms (default 120000). */
  timeoutMs?: number;
}

/** Resolve the installed harness CLI entry path. */
export function resolveDshBin(
  requireFn: NodeRequire = createRequire(import.meta.url),
): { ok: true; bin: string } | { ok: false; detail: string } {
  try {
    const manifestPath = requireFn.resolve(`${HARNESS_PACKAGE_NAME}/package.json`);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      bin?: Record<string, string> | string;
    };
    const relative =
      typeof manifest.bin === 'string'
        ? manifest.bin
        : (manifest.bin?.['dsh'] ?? Object.values(manifest.bin ?? {})[0]);
    if (relative === undefined) {
      return { ok: false, detail: `${HARNESS_PACKAGE_NAME} declares no bin entry` };
    }
    return { ok: true, bin: join(dirname(manifestPath), relative) };
  } catch (cause) {
    return {
      ok: false,
      detail: `cannot resolve harness CLI: ${(cause as Error).message}`,
    };
  }
}

const DEFAULT_LAUNCH_TIMEOUT_MS = 120_000;

/** Outcome of one harness CLI launch. */
export interface DshLaunch {
  /** Exit status, or null when the process never started or was killed. */
  status: number | null;
  /** Signal that ended the process (SIGTERM on timeout), if any. */
  signal: NodeJS.Signals | null;
  /** Launch error code, e.g. EPERM when the environment refuses to start a child process. */
  errorCode: string | undefined;
  stdout: string;
  stderr: string;
  /** Timeout applied to this launch, in ms. */
  timeoutMs: number;
}

/** Launch error codes meaning the environment refused to start a child process. */
const ENVIRONMENT_BLOCKED_CODES: ReadonlySet<string> = new Set(['EPERM', 'EACCES']);

/**
 * Explain why a launch did not exit 0. Environment problems (a blocked
 * launch, a timeout, a kill) are reported separately from the harness
 * itself exiting non-zero, so a sandbox restriction is not mistaken for a
 * code regression.
 */
export function describeLaunchFailure(launch: DshLaunch): string {
  if (launch.errorCode !== undefined && ENVIRONMENT_BLOCKED_CODES.has(launch.errorCode)) {
    return (
      `launch blocked by the environment (${launch.errorCode}): this sandbox does not ` +
      'allow child processes; not a harness or code failure'
    );
  }
  if (launch.errorCode === 'ETIMEDOUT') {
    // The child may have logged the reason it hung before being killed;
    // dropping that evidence would make a code regression look like a slow
    // environment.
    return (
      `timed out after ${launch.timeoutMs} ms (${launch.signal ?? 'no signal'})` +
      (launch.stderr.length > 0 ? `: ${launch.stderr.slice(0, 500)}` : '')
    );
  }
  if (launch.errorCode !== undefined) {
    return `could not launch (${launch.errorCode})`;
  }
  if (launch.status === null) {
    return (
      `killed by ${launch.signal ?? 'an unknown signal'}` +
      (launch.stderr.length > 0 ? `: ${launch.stderr.slice(0, 500)}` : '')
    );
  }
  return `exited ${launch.status}: ${launch.stderr.slice(0, 500)}`;
}

function runDsh(
  args: string[],
  options: HarnessProcessOptions,
  stdin?: string,
  extraEnv?: NodeJS.ProcessEnv,
): DshLaunch {
  const timeoutMs = options.timeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS;
  const result = spawnSync(process.execPath, [options.dshBin, ...args], {
    encoding: 'utf8',
    timeout: timeoutMs,
    env: { ...(options.env ?? process.env), DSH_HOME: options.dshHome, ...extraEnv },
    input: stdin,
  });
  return {
    status: result.status,
    signal: result.signal,
    errorCode: (result.error as NodeJS.ErrnoException | undefined)?.code,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    timeoutMs,
  };
}

/** Boot the headless profile's composition and capture its config dump. */
export function dumpHeadlessConfig(options: HarnessProcessOptions): CheckResult & { dump: string } {
  const launch = runDsh(['--profile', 'headless', '--dump-config'], options);
  const ok = launch.status === 0 && launch.stdout.length > 0;
  let detail: string;
  if (ok) {
    detail = `headless profile composed ${parseDumpedRowIds(launch.stdout).size} plugin rows`;
  } else if (launch.status === 0) {
    detail = 'headless profile exited 0 but printed no configuration';
  } else {
    detail = `headless profile failed to boot: ${describeLaunchFailure(launch)}`;
  }
  return { name: 'headless-profile-boots', ok, detail, dump: launch.stdout };
}

/**
 * Launch the headless profile with DSH_PERMISSION_MODE actually set in the
 * child environment and confirm its sandbox policy reads that variable.
 * `--dump-config` prints the policy's unevaluated expression, so the mode's
 * effect is verified structurally: the launch must succeed under the env
 * pin, the composed sandbox policy must still reference
 * DSH_PERMISSION_MODE (a harness that dropped env-driven restriction fails
 * here instead of silently falling back to its default), and the policy
 * must still resolve to the expected mode. Enforcement inside a running
 * session is not verified here.
 */
export function checkSandboxRestriction(
  options: HarnessProcessOptions,
  mode: PermissionMode,
): CheckResult {
  const launch = runDsh(['--profile', 'headless', '--dump-config'], options, undefined, {
    DSH_PERMISSION_MODE: mode,
  });
  if (launch.status !== 0) {
    return {
      name: 'sandbox-restriction',
      ok: false,
      detail:
        `headless profile failed to boot with DSH_PERMISSION_MODE="${mode}": ` +
        describeLaunchFailure(launch),
    };
  }
  if (launch.stdout.length === 0) {
    return {
      name: 'sandbox-restriction',
      ok: false,
      detail:
        `headless profile exited 0 with DSH_PERMISSION_MODE="${mode}" but printed no ` +
        'configuration; cannot verify sandbox restriction',
    };
  }
  if (!launch.stdout.includes('process.env.DSH_PERMISSION_MODE')) {
    return {
      name: 'sandbox-restriction',
      ok: false,
      detail:
        'the composed sandbox policy no longer references process.env.DSH_PERMISSION_MODE; ' +
        `the harness may no longer support env-driven restriction to "${mode}"`,
    };
  }
  if (!launch.stdout.includes('process.env.DSH_PERMISSION_MODE')) {
    return {
      name: 'sandbox-restriction',
      ok: false,
      detail: 'sandbox policy does not read DSH_PERMISSION_MODE',
    };
  }
  const rowCheck = checkSandboxMode(launch.stdout, mode);
  return {
    name: 'sandbox-restriction',
    ok: rowCheck.ok,
    detail: rowCheck.ok
      ? `profile boots with DSH_PERMISSION_MODE="${mode}" and its sandbox policy reads ` +
        'that variable (enforcement inside a session is not verified here)'
      : rowCheck.detail,
  };
}

/** Verify the SDK profile starts and exits cleanly on stdin EOF (no credentials needed). */
export function checkSdkProfileStarts(options: HarnessProcessOptions): CheckResult {
  const launch = runDsh(['--profile', 'sdk'], options, '');
  return {
    name: 'sdk-profile-starts',
    ok: launch.status === 0,
    detail:
      launch.status === 0
        ? 'SDK profile started and shut down cleanly on stdin EOF'
        : `SDK profile did not start cleanly: ${describeLaunchFailure(launch)}`,
  };
}

/**
 * PB-017: compose the sdk profile with the adapter's no-delegation patch and
 * confirm every agent-starting tool row is disabled. This checks the composed
 * configuration, which needs no credentials; it does not run a model.
 */
export function checkDelegationToolsDisabled(options: HarnessProcessOptions): CheckResult {
  const patch = writeNoDelegationPatch();
  try {
    const launch = runDsh(['--profile', 'sdk', '--patch', patch.path, '--dump-config'], options);
    if (launch.status !== 0 || launch.stdout.length === 0) {
      return {
        name: 'delegation-tools-disabled',
        ok: false,
        detail: `sdk profile with the no-delegation patch did not compose: ${describeLaunchFailure(launch)}`,
      };
    }
    const { enabled, missing } = delegationRowsLeftEnabled(launch.stdout);
    const ok = enabled.length === 0 && missing.length === 0;
    return {
      name: 'delegation-tools-disabled',
      ok,
      detail: ok
        ? `no-delegation patch disables ${HARNESS_DELEGATION_ROWS.length} agent-starting rows ` +
          `(${HARNESS_DELEGATION_ROWS.join(', ')}); composed config only, no model run`
        : [
            enabled.length > 0 ? `still enabled: ${enabled.join(', ')}` : '',
            missing.length > 0
              ? `not in the sdk profile (harness changed?): ${missing.join(', ')}`
              : '',
          ]
            .filter((part) => part !== '')
            .join('; '),
    };
  } finally {
    patch.remove();
  }
}

/** Complete verification report. */
export interface VerificationReport {
  passed: boolean;
  checks: CheckResult[];
}

/** Run every verification check and return the structured report. */
export function runVerification(options: HarnessProcessOptions): VerificationReport {
  const checks: CheckResult[] = [];
  checks.push(checkNodeVersion());
  const versionCheck = checkHarnessVersion();
  checks.push(versionCheck);
  if (!versionCheck.ok) {
    // Without the right harness installed, process checks would test the wrong thing.
    return { passed: false, checks };
  }
  const headless = dumpHeadlessConfig(options);
  checks.push({ name: headless.name, ok: headless.ok, detail: headless.detail });
  if (headless.ok) {
    checks.push(...checkCapabilities(headless.dump));
    checks.push(checkSandboxMode(headless.dump, 'workspace-write'));
  }
  checks.push(checkSandboxRestriction(options, 'workspace-write'));
  checks.push(checkSdkProfileStarts(options));
  checks.push(checkDelegationToolsDisabled(options));
  return { passed: checks.every((c) => c.ok), checks };
}
