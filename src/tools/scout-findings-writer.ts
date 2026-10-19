/**
 * write_scout_findings: a Case Scout's only write capability.
 *
 * Validates the findings record and pins the destination under the
 * workspace's research/ area — research/scouts/<fileName>, the directory the
 * Workspace Lead skeleton already uses for scout output. Single safe
 * filename segments only; existing files are never overwritten.
 */
import { z } from 'zod';
import type { TypedTool } from '../harness/types.js';
import { parseScoutFindings } from '../schemas/scout-findings.js';
import { SafeFileName, writeAreaJsonNoOverwrite } from './workspace-files.js';

/** The literal destination area, relative to the workspace root. */
const SCOUT_AREA = ['research', 'scouts'] as const;

const Input = z.strictObject({
  /** One safe filename segment; the writer pins everything around it. */
  fileName: SafeFileName,
  /** The ScoutFindings record, validated before anything is written. */
  findings: z.unknown(),
});

const Output = z.strictObject({
  /** Workspace-relative path of the written findings. */
  path: z.string().min(1),
  findingsId: z.string().min(1),
});

/** Build the tool bound to one workspace root. Register per run. */
export function makeScoutFindingsWriter(workspaceRoot: string): TypedTool {
  return {
    name: 'write_scout_findings',
    description:
      'Write one schema-validated ScoutFindings record (source candidates and open ' +
      'questions) into the task workspace under research/scouts/. fileName must be a ' +
      'single safe filename segment; existing files are never overwritten. ' +
      'Returns { path, findingsId }.',
    mutability: 'task-scoped-write',
    inputSchema: Input,
    outputSchema: Output,
    async execute(raw) {
      const input = Input.parse(raw);
      const findings = parseScoutFindings(input.findings);
      const written = writeAreaJsonNoOverwrite(workspaceRoot, SCOUT_AREA, input.fileName, findings);
      return Output.parse({ path: written.path, findingsId: findings.findingsId });
    },
  };
}
