/**
 * PB-017: a harness profile patch that removes every model-facing tool able
 * to start another agent.
 *
 * Prebreak's Workspace Lead is application code: it launches each specialist
 * as its own harness session and never needs the harness's delegation tools.
 * A specialist session with those tools could launch agents of its own,
 * below the one level the pipeline allows. The adapter does not pass
 * per-session tool allowlists to the harness (the SDK has no such option),
 * so the tools are removed for the whole runtime instead, with `disabled:
 * true` on their plugin rows. The pinned loader documents `disabled` as
 * "stops the entry and prevents it from starting".
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Plugin rows of the pinned sdk profile that start agents or control them:
 * `subagent`, `subagent_fork`, `workflow` (fans a script out over
 * subagents), `ralph` (a loop of fresh child agents), and the controls for
 * continuable children (`send_message`, `interrupt_agent`, `list_agents`).
 */
export const HARNESS_DELEGATION_ROWS = [
  'tool-subagent',
  'tool-subagent-fork',
  'tool-workflow',
  'tool-ralph',
  'tool-subagent-control',
  'tool-subagent-list-agents',
] as const;

/** The patch file's YAML: one `disabled: true` override per row. */
export function noDelegationPatchYaml(): string {
  return HARNESS_DELEGATION_ROWS.map((id) => `- id: ${id}\n  disabled: true\n`).join('');
}

/** A patch file written to its own temporary directory; `remove()` deletes both. */
export interface NoDelegationPatchFile {
  path: string;
  remove(): void;
}

/** Write the patch to a fresh temporary directory for one runtime launch. */
export function writeNoDelegationPatch(): NoDelegationPatchFile {
  const dir = mkdtempSync(join(tmpdir(), 'prebreak-dsh-patch-'));
  const path = join(dir, 'no-delegation.patch.yml');
  writeFileSync(path, noDelegationPatchYaml(), { flag: 'wx' });
  return { path, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Split a `--dump-config` dump into each top-level row's text, keyed by row id. */
export function dumpRowBlocks(dump: string): Map<string, string> {
  const blocks = new Map<string, string>();
  let id: string | undefined;
  let lines: string[] = [];
  const flush = () => {
    if (id !== undefined) blocks.set(id, lines.join('\n'));
  };
  for (const line of dump.split('\n')) {
    const match = /^- id: (\S+)/.exec(line);
    if (match !== null) {
      flush();
      id = match[1];
      lines = [line];
    } else if (id !== undefined && !line.startsWith('- ')) {
      lines.push(line);
    }
  }
  flush();
  return blocks;
}

/** Delegation rows present in the dump but not disabled, and rows missing from it. */
export function delegationRowsLeftEnabled(dump: string): { enabled: string[]; missing: string[] } {
  const blocks = dumpRowBlocks(dump);
  const enabled: string[] = [];
  const missing: string[] = [];
  // Row-level keys sit two spaces in; a `disabled` nested deeper (in config) is not the row's.
  const rowDisabled = /^ {2}disabled: true\s*$/m;
  for (const id of HARNESS_DELEGATION_ROWS) {
    const block = blocks.get(id);
    if (block === undefined) missing.push(id);
    else if (!rowDisabled.test(block)) enabled.push(id);
  }
  return { enabled, missing };
}
