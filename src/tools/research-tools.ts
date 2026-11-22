/**
 * PB-063: the research toolset a Claude tool launch may advertise.
 *
 * Three read-only tools behind the PB-015 permission gate — `read` (the
 * task's own workspace text), `web_search` (one configurable public search
 * endpoint), and `web_fetch` (one public page or file) — plus the capture
 * sink every fetched byte passes through before any content is returned
 * (PB-064 implements persistence; tests capture in memory).
 *
 * Decision recorded on PB-063: the typed WRITER tools stay orchestration-
 * owned and are NOT advertised to the model. Agents keep returning a
 * structured session reply and orchestration writes through the existing
 * typed writers, so every write stays deterministic, schema-pinned, and
 * reviewable; the model-callable set for research is read-only.
 *
 * Registration stays explicit per run (see docs/adding-a-tool.md): the run
 * code registers these tools on the runtime and launches specialists with
 * the allowlist the role's policy permits.
 */
import type { TypedTool } from '../harness/types.js';
import { type CaptureSink } from './guarded-fetch.js';
import { makeReadWorkspaceTool } from './read-workspace.js';
import { makeWebFetchTool, type WebFetchToolOptions } from './web-fetch.js';
import { makeWebSearchTool, type WebSearchToolOptions } from './web-search.js';

export interface ResearchToolsetOptions {
  /** The task workspace root `read` is pinned to. */
  workspaceRoot: string;
  /** Where fetched bytes go before any content is returned (PB-064 seam). */
  capture: CaptureSink;
  webFetch?: Omit<WebFetchToolOptions, 'capture' | 'allowLoopback'>;
  webSearch?: Omit<WebSearchToolOptions, 'capture' | 'allowLoopback'>;
  read?: { maxBytes?: number };
  /** Tests only: allow the network tools to reach the loopback addresses. */
  allowLoopback?: boolean;
}

/** Build the three research tools. Register each on the runtime per run. */
export function makeResearchTools(options: ResearchToolsetOptions): TypedTool[] {
  const allowLoopback = options.allowLoopback ?? false;
  return [
    makeReadWorkspaceTool(options.workspaceRoot, options.read),
    makeWebSearchTool({ capture: options.capture, allowLoopback, ...(options.webSearch ?? {}) }),
    makeWebFetchTool({ capture: options.capture, allowLoopback, ...(options.webFetch ?? {}) }),
  ];
}
