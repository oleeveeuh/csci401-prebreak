/**
 * The shipped application tools' mutability classes, keyed by tool name.
 *
 * The runtimes learn these classes at `registerTool` time; a validator that
 * must reason about a configuration BEFORE any runtime exists (the case-scout
 * config check, for example) reads them from this table instead. Keep it in
 * sync with the tools in src/tools/ — the matrix test in
 * tests/harness/tool-permissions.test.ts and the case-scout tool-policy test
 * both pin the classes, so drift fails CI.
 */
import type { ToolMutabilityClass } from '../harness/types.js';

export const APPLICATION_TOOL_CLASSES: Readonly<Record<string, ToolMutabilityClass>> = {
  inspect_workspace: 'read-only',
  write_research_packet: 'task-scoped-write',
  write_scout_findings: 'task-scoped-write',
  write_verification_record: 'task-scoped-write',
};
