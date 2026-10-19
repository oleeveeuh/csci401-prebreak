/**
 * inspect_workspace: read-only inspection of the bound workspace.
 *
 * A typed wrapper over the workspace initializer's inspector so roles with
 * only read access can check workspace integrity without raw filesystem
 * tools. Deterministic: it reads the workspace root the tool was bound to
 * and reports what is missing, exactly like inspectWorkspace.
 */
import { z } from 'zod';
import type { TypedTool } from '../harness/types.js';
import { inspectWorkspace } from '../orchestration/workspace-initializer.js';

/** The inspection result, schema-shaped so the pinned output stays enforced. */
const InspectionOutput = z.strictObject({
  valid: z.boolean(),
  missing: z.array(z.string()),
  formatVersion: z.string().nullable(),
  createdAt: z.string().nullable(),
  projectId: z.string().nullable(),
});

/** Build the tool bound to one workspace root. Register per run. */
export function makeInspectWorkspaceTool(workspaceRoot: string): TypedTool {
  return {
    name: 'inspect_workspace',
    description:
      'Inspect the integrity of the current task workspace: required files present and ' +
      'workspace metadata readable. Read-only; returns { valid, missing, formatVersion, ' +
      'createdAt, projectId }.',
    mutability: 'read-only',
    inputSchema: z.strictObject({}),
    outputSchema: InspectionOutput,
    async execute(raw) {
      z.strictObject({}).parse(raw);
      const inspection = inspectWorkspace(workspaceRoot);
      return InspectionOutput.parse({
        valid: inspection.valid,
        missing: inspection.missing,
        formatVersion: inspection.formatVersion ?? null,
        createdAt: inspection.createdAt ?? null,
        projectId: inspection.projectId ?? null,
      });
    },
  };
}
