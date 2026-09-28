import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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

afterAll(() => {
  for (const home of tempHomes) {
    rmSync(home, { recursive: true, force: true });
  }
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
