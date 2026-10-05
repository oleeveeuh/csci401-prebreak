import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  checkCapabilities,
  checkHarnessVersion,
  checkNodeVersion,
  checkSandboxMode,
  checkSandboxRestriction,
  checkSdkProfileStarts,
  compareDottedVersions,
  describeLaunchFailure,
  type DshLaunch,
  dumpHeadlessConfig,
  parseDumpedRowIds,
  resolveDshBin,
  runVerification,
} from '../../src/harness/verify-installation.js';
import { HARNESS_PINNED_VERSION } from '../../src/harness/profile-config.js';

const tempHomes: string[] = [];
function makeDshHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'prebreak-verify-test-'));
  tempHomes.push(home);
  return home;
}

/**
 * A fake dsh CLI: a plain Node script the process-backed checks spawn with
 * `node <fixture>`, so their branches are testable without the real harness.
 */
const fixtureDir = mkdtempSync(join(tmpdir(), 'prebreak-verify-fixture-'));
function writeDshFixture(name: string, body: string): string {
  const path = join(fixtureDir, name);
  writeFileSync(path, body);
  return path;
}

afterAll(() => {
  for (const home of tempHomes) {
    rmSync(home, { recursive: true, force: true });
  }
  rmSync(fixtureDir, { recursive: true, force: true });
});

describe('checkNodeVersion', () => {
  it('accepts the minimum and later versions', () => {
    expect(checkNodeVersion('22.19.0').ok).toBe(true);
    expect(checkNodeVersion('22.19.5').ok).toBe(true);
    expect(checkNodeVersion('24.1.0').ok).toBe(true);
    expect(checkNodeVersion('26.10.0').ok).toBe(true);
  });

  it('rejects unsupported versions with a clear message', () => {
    for (const version of ['18.0.0', '22.18.9', '21.9.9']) {
      const result = checkNodeVersion(version);
      expect(result.ok, version).toBe(false);
      expect(result.detail).toMatch(/requires >= 22\.19\.0/);
    }
  });

  it('checks the running Node by default', () => {
    // This test only runs because the environment satisfies the minimum.
    expect(checkNodeVersion().ok).toBe(true);
  });
});

describe('compareDottedVersions', () => {
  it('orders dotted versions', () => {
    expect(compareDottedVersions('22.19.0', '22.19.0')).toBe(0);
    expect(compareDottedVersions('23.0.0', '22.19.0')).toBe(1);
    expect(compareDottedVersions('22.19.0', '22.19.1')).toBe(-1);
    expect(compareDottedVersions('26.10.0', '22.19.0')).toBe(1);
  });
});

describe('checkHarnessVersion', () => {
  /** Build a require-like object resolving to a real manifest path. */
  function requireResolving(manifestPath: string): NodeRequire {
    return { resolve: () => manifestPath } as unknown as NodeRequire;
  }

  it('accepts a manifest at the exact pin', () => {
    // Resolve the real installed harness manifest and assert acceptance.
    const result = checkHarnessVersion();
    expect(result.ok).toBe(true);
    expect(result.detail).toMatch(new RegExp(`exactly ${HARNESS_PINNED_VERSION}`));
  });

  it('rejects a wrong version with a clear message', () => {
    // Point the check at a manifest with a different version (this repo's own).
    const thisRepoManifest = join(import.meta.dirname, '../../package.json');
    JSON.parse(readFileSync(thisRepoManifest, 'utf8')); // sanity: it is a manifest
    const result = checkHarnessVersion(requireResolving(thisRepoManifest));
    expect(result.ok).toBe(false);
    expect(result.detail).toMatch(/pins 0\.1\.5-rc\.2 exactly/);
  });

  it('reports a missing package clearly', () => {
    const result = checkHarnessVersion({
      resolve: () => {
        throw new Error('Cannot find module');
      },
    } as unknown as NodeRequire);
    expect(result.ok).toBe(false);
    expect(result.detail).toMatch(/is not installed/);
  });
});

describe('dump parsing', () => {
  const dump = `
- id: timer
  name: '@deepseek-ai/cordis-plugin-timer'
- id: sandbox-policy
  name: '@deepseek-ai/dsh-sandbox-policy'
  config:
    mode: !!js process.env.DSH_PERMISSION_MODE ?? 'workspace-write'
- id: tool-bash
  name: '@deepseek-ai/dsh-tool-bash'
`;

  it('parses top-level row ids only', () => {
    const ids = parseDumpedRowIds(dump);
    expect(ids.has('timer')).toBe(true);
    expect(ids.has('sandbox-policy')).toBe(true);
    expect(ids.has('config')).toBe(false);
  });

  it('detects missing capability rows', () => {
    const results = checkCapabilities(dump);
    const fsCheck = results.find((r) => r.name === 'capability:workspace file access');
    expect(fsCheck?.ok).toBe(false);
    const shellCheck = results.find((r) => r.name.startsWith('capability:shell'));
    expect(shellCheck?.ok).toBe(false); // bash-sandbox absent from this synthetic dump
  });

  it('detects the workspace-write sandbox default', () => {
    expect(checkSandboxMode(dump, 'workspace-write').ok).toBe(true);
    expect(checkSandboxMode(dump, 'read-only').ok).toBe(false);
  });
});

describe('runDsh child environment', () => {
  it('defaults to process.env when options.env is omitted', () => {
    process.env['PREBREAK_ENV_PROBE'] = 'inherited-123';
    const bin = writeDshFixture(
      'echo-env.js',
      "console.log('probe:' + (process.env.PREBREAK_ENV_PROBE ?? 'unset'));\n",
    );
    try {
      const result = dumpHeadlessConfig({ dshBin: bin, dshHome: makeDshHome() });
      expect(result.dump).toContain('probe:inherited-123');
    } finally {
      delete process.env['PREBREAK_ENV_PROBE'];
    }
  });

  it('passes an explicit child environment through and still injects DSH_HOME', () => {
    const bin = writeDshFixture(
      'echo-explicit-env.js',
      "console.log('probe:' + (process.env.PREBREAK_ENV_PROBE ?? 'unset'));\n" +
        "console.log('home:' + (process.env.DSH_HOME ?? 'unset'));\n",
    );
    const result = dumpHeadlessConfig({
      dshBin: bin,
      dshHome: makeDshHome(),
      env: { PREBREAK_ENV_PROBE: 'explicit-456' },
    });
    expect(result.dump).toContain('probe:explicit-456');
    expect(result.dump).toMatch(/home:.+\//);
  });
});

describe('checkSandboxRestriction', () => {
  /** Dump that echoes the mode it actually received plus the env template line. */
  const echoModeFixture = `console.log('- id: sandbox-policy');
console.log('  config:');
console.log("    mode: '" + (process.env.DSH_PERMISSION_MODE ?? 'unset') + "'");
console.log('  template: !!js process.env.DSH_PERMISSION_MODE');
`;

  it('passes when the env-restricted profile boots and its policy references the mode', () => {
    const bin = writeDshFixture('restricted-ok.js', echoModeFixture);
    const result = checkSandboxRestriction(
      { dshBin: bin, dshHome: makeDshHome() },
      'workspace-write',
    );
    // The echoed mode proves DSH_PERMISSION_MODE actually reached the child.
    expect(result.ok, result.detail).toBe(true);
  });

  it('fails when the composed policy resolves to a different mode', () => {
    // The policy still references the env var but resolves to a fixed mode
    // regardless of it — e.g. a harness that stopped honoring the override.
    const bin = writeDshFixture(
      'restricted-wrong-mode.js',
      `console.log('- id: sandbox-policy');
console.log('  config:');
console.log("    mode: 'workspace-write'");
console.log('  template: !!js process.env.DSH_PERMISSION_MODE');
`,
    );
    const result = checkSandboxRestriction({ dshBin: bin, dshHome: makeDshHome() }, 'read-only');
    expect(result.ok).toBe(false);
    expect(result.detail).toMatch(/does not reference "read-only"/);
  });

  it('reports a clear failure when the restricted profile prints no configuration', () => {
    const bin = writeDshFixture('empty-dump.js', 'process.exit(0);\n');
    const result = checkSandboxRestriction(
      { dshBin: bin, dshHome: makeDshHome() },
      'workspace-write',
    );
    expect(result.ok).toBe(false);
    expect(result.detail).toMatch(/printed no configuration/);
  });
});

describe('process-backed checks', () => {
  it('resolves the installed dsh CLI', () => {
    const resolved = resolveDshBin();
    expect(resolved.ok).toBe(true);
  });

  it('boots the headless profile and verifies capabilities and sandbox', () => {
    const bin = resolveDshBin();
    if (!bin.ok) {
      throw new Error(bin.detail);
    }
    const options = { dshBin: bin.bin, dshHome: makeDshHome() };
    const dumpResult = dumpHeadlessConfig(options);
    expect(dumpResult.ok, dumpResult.detail).toBe(true);
    expect(checkCapabilities(dumpResult.dump).every((c) => c.ok)).toBe(true);
    expect(checkSandboxMode(dumpResult.dump, 'workspace-write').ok).toBe(true);
    const restriction = checkSandboxRestriction(options, 'workspace-write');
    expect(restriction.ok, restriction.detail).toBe(true);
    expect(restriction.detail).toMatch(/DSH_PERMISSION_MODE="workspace-write"/);
    const sdk = checkSdkProfileStarts(options);
    expect(sdk.ok, sdk.detail).toBe(true);
  }, 240_000);

  it('runs the full verification against the real installation', () => {
    const bin = resolveDshBin();
    if (!bin.ok) {
      throw new Error(bin.detail);
    }
    const report = runVerification({ dshBin: bin.bin, dshHome: makeDshHome() });
    const failed = report.checks.filter((c) => !c.ok);
    expect(failed, failed.map((f) => `${f.name}: ${f.detail}`).join('; ')).toEqual([]);
    expect(report.passed).toBe(true);
  }, 240_000);
});

describe('describeLaunchFailure', () => {
  function launch(overrides: Partial<DshLaunch>): DshLaunch {
    return {
      status: null,
      signal: null,
      errorCode: undefined,
      stdout: '',
      stderr: '',
      timeoutMs: 120_000,
      ...overrides,
    };
  }

  it('reports a launch the environment refused as an environment problem', () => {
    for (const errorCode of ['EPERM', 'EACCES']) {
      const detail = describeLaunchFailure(launch({ errorCode }));
      expect(detail, errorCode).toMatch(
        new RegExp(`launch blocked by the environment \\(${errorCode}\\)`),
      );
      expect(detail).toMatch(/not a harness or code failure/);
    }
  });

  it('reports a timeout with its limit and signal', () => {
    const detail = describeLaunchFailure(
      launch({ errorCode: 'ETIMEDOUT', signal: 'SIGTERM', timeoutMs: 5000 }),
    );
    expect(detail).toBe('timed out after 5000 ms (SIGTERM)');
  });

  it('keeps captured stderr on the timeout path', () => {
    // A boot hang that logged before the kill must not lose its evidence.
    const detail = describeLaunchFailure(
      launch({ errorCode: 'ETIMEDOUT', signal: 'SIGTERM', stderr: 'plugin x failed to load' }),
    );
    expect(detail).toBe('timed out after 120000 ms (SIGTERM): plugin x failed to load');
  });

  it('keeps captured stderr on the killed-by-signal path', () => {
    const detail = describeLaunchFailure(launch({ signal: 'SIGKILL', stderr: 'oom' }));
    expect(detail).toBe('killed by SIGKILL: oom');
  });

  it('reports other launch errors by code', () => {
    expect(describeLaunchFailure(launch({ errorCode: 'ENOENT' }))).toBe(
      'could not launch (ENOENT)',
    );
  });

  it('reports a killed process by signal', () => {
    expect(describeLaunchFailure(launch({ signal: 'SIGKILL' }))).toBe('killed by SIGKILL');
  });

  it('reports a non-zero exit with its stderr', () => {
    expect(describeLaunchFailure(launch({ status: 2, stderr: 'boom' }))).toBe('exited 2: boom');
  });
});

describe('launch diagnostics with stand-in harness CLIs', () => {
  /** Write a stand-in for the harness CLI entry and return its path. */
  function fakeDshBin(source: string): string {
    const bin = join(makeDshHome(), 'fake-dsh.mjs');
    writeFileSync(bin, source);
    return bin;
  }

  const dumpReadingMode = [
    '- id: sandbox-policy',
    "  name: '@deepseek-ai/dsh-sandbox-policy'",
    '  config:',
    "    mode: !!js process.env.DSH_PERMISSION_MODE ?? 'workspace-write'",
  ].join('\n');

  it('sets DSH_PERMISSION_MODE only for the restriction check', () => {
    const dshBin = fakeDshBin(
      [
        'if (process.env.DSH_PERMISSION_MODE !== "workspace-write") {',
        '  process.stderr.write("mode not set");',
        '  process.exit(3);',
        '}',
        `console.log(${JSON.stringify(dumpReadingMode)});`,
      ].join('\n'),
    );
    const options = { dshBin, dshHome: makeDshHome() };
    const restriction = checkSandboxRestriction(options, 'workspace-write');
    expect(restriction.ok, restriction.detail).toBe(true);
    const plainBoot = dumpHeadlessConfig(options);
    expect(plainBoot.ok).toBe(false);
    expect(plainBoot.detail).toBe('headless profile failed to boot: exited 3: mode not set');
  });

  it('fails the restriction check when the policy does not read DSH_PERMISSION_MODE', () => {
    const dshBin = fakeDshBin(
      `console.log(${JSON.stringify("- id: sandbox-policy\n  mode: 'workspace-write'")});\n`,
    );
    const restriction = checkSandboxRestriction(
      { dshBin, dshHome: makeDshHome() },
      'workspace-write',
    );
    expect(restriction.ok).toBe(false);
    expect(restriction.detail).toMatch(/no longer references process\.env\.DSH_PERMISSION_MODE/);
  });

  it('reports a real timeout instead of a bare exit code', () => {
    const dshBin = fakeDshBin('setTimeout(() => {}, 10_000);\n');
    const sdk = checkSdkProfileStarts({ dshBin, dshHome: makeDshHome(), timeoutMs: 200 });
    expect(sdk.ok).toBe(false);
    expect(sdk.detail).toBe('SDK profile did not start cleanly: timed out after 200 ms (SIGTERM)');
  });
});
