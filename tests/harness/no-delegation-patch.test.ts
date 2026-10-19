import { afterAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  delegationRowsLeftEnabled,
  dumpRowBlocks,
  HARNESS_DELEGATION_ROWS,
  noDelegationPatchYaml,
  writeNoDelegationPatch,
} from '../../src/harness/no-delegation-patch.js';
import {
  checkDelegationToolsDisabled,
  resolveDshBin,
} from '../../src/harness/verify-installation.js';
import { spawnSync } from 'node:child_process';

const homes: string[] = [];
const newHome = () => {
  const home = mkdtempSync(join(tmpdir(), 'prebreak-no-delegation-test-'));
  homes.push(home);
  return home;
};
afterAll(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

describe('the no-delegation patch', () => {
  it('disables every agent-starting row, and nothing else', () => {
    const yaml = noDelegationPatchYaml();
    for (const id of HARNESS_DELEGATION_ROWS) {
      expect(yaml).toContain(`- id: ${id}\n  disabled: true\n`);
    }
    expect(yaml.match(/^- id: /gm)).toHaveLength(HARNESS_DELEGATION_ROWS.length);
  });

  it('is written to its own temporary directory and removed with it', () => {
    const patch = writeNoDelegationPatch();
    expect(readFileSync(patch.path, 'utf8')).toBe(noDelegationPatchYaml());
    patch.remove();
    expect(existsSync(dirname(patch.path))).toBe(false);
  });
});

describe('reading a dumped config', () => {
  const dump = [
    '- id: tool-subagent',
    "  name: '@deepseek-ai/dsh-tool-subagent'",
    '  disabled: true',
    '- id: tool-workflow',
    "  name: '@deepseek-ai/dsh-tool-workflow'",
    '- id: tool-ralph',
    '  config:',
    '    disabled: true',
  ].join('\n');

  it('splits the dump into rows', () => {
    const blocks = dumpRowBlocks(dump);
    expect([...blocks.keys()]).toEqual(['tool-subagent', 'tool-workflow', 'tool-ralph']);
  });

  it('reports rows left enabled and rows missing', () => {
    expect(delegationRowsLeftEnabled(dump)).toEqual({
      // A `disabled` key nested in config does not disable the row.
      enabled: ['tool-workflow', 'tool-ralph'],
      missing: ['tool-subagent-fork', 'tool-subagent-control', 'tool-subagent-list-agents'],
    });
  });
});

describe('the pinned harness with and without the patch', () => {
  const bin = resolveDshBin();
  if (!bin.ok) throw new Error(bin.detail);

  function dumpSdk(extraArgs: string[]): string {
    const result = spawnSync(
      process.execPath,
      [bin.ok ? bin.bin : '', '--profile', 'sdk', ...extraArgs, '--dump-config'],
      { encoding: 'utf8', env: { DSH_HOME: newHome() }, timeout: 120_000 },
    );
    if (result.status !== 0) throw new Error(`dump failed: ${result.stderr}`);
    return result.stdout;
  }

  it('leaves every delegation row enabled without the patch', () => {
    expect(delegationRowsLeftEnabled(dumpSdk([]))).toEqual({
      enabled: [...HARNESS_DELEGATION_ROWS],
      missing: [],
    });
  }, 240_000);

  it('disables every delegation row with the patch, changing no other row', () => {
    const patch = writeNoDelegationPatch();
    try {
      const before = dumpRowBlocks(dumpSdk([]));
      const after = dumpRowBlocks(dumpSdk(['--patch', patch.path]));
      expect(delegationRowsLeftEnabled([...after.values()].join('\n'))).toEqual({
        enabled: [],
        missing: [],
      });
      expect([...after.keys()]).toEqual([...before.keys()]);
      for (const [id, block] of before) {
        if ((HARNESS_DELEGATION_ROWS as readonly string[]).includes(id)) continue;
        // Other rows are unchanged apart from the loader's provenance comments.
        const strip = (text: string) => text.replace(/^# == .*$/gm, '').trim();
        expect(strip(after.get(id)!), id).toBe(strip(block));
      }
    } finally {
      patch.remove();
    }
  }, 240_000);

  it('passes the verify:harness check', () => {
    const result = checkDelegationToolsDisabled({
      dshBin: bin.ok ? bin.bin : '',
      dshHome: newHome(),
    });
    expect(result.ok, result.detail).toBe(true);
    expect(result.detail).toMatch(/disables 6 agent-starting rows/);
  }, 240_000);
});
