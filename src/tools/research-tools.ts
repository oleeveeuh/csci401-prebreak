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
 * the allowlist the role's policy permits. PB-069: the Lead command
 * (src/orchestration/lead-command.ts) is that run code; it binds the PB-064
 * capture store as the sink and one reply allowance per launch, so `read`
 * and `web_fetch` reply in bounded windows that fit the conversation cap.
 *
 * PB-071: both tools share one captured-PDF reader over the workspace, so a
 * PDF `web_fetch` captures is extracted at once and `read` pages through it
 * in the same launch.
 */
import type { TypedTool } from '../harness/types.js';
import { capturedPdfReader } from '../documents/captured-pdf.js';
import { type CaptureSink, type RefusalSink } from './guarded-fetch.js';
import { makeReadWorkspaceTool } from './read-workspace.js';
import { conversationBytesOf, type ReplyAllowance } from './text-window.js';
import { makeWebFetchTool, type WebFetchToolOptions } from './web-fetch.js';
import { makeWebSearchTool, type WebSearchToolOptions } from './web-search.js';

export interface ResearchToolsetOptions {
  /** The task workspace root `read` is pinned to. */
  workspaceRoot: string;
  /** Where fetched bytes go before any content is returned (PB-064 seam). */
  capture: CaptureSink;
  /** Where a refused fetch or search is recorded (PB-076 seam). */
  refusals?: RefusalSink;
  webFetch?: Omit<WebFetchToolOptions, 'capture' | 'allowLoopback'>;
  webSearch?: Omit<WebSearchToolOptions, 'capture' | 'allowLoopback'>;
  read?: { maxBytes?: number };
  /** Text bytes in one `read` / `web_fetch` window (default 4,000). */
  windowBytes?: number;
  /** One launch's room for tool replies, shared by the three tools; the
   * dispatcher resets it before each launch (PB-069). */
  allowance?: ReplyAllowance;
  /** Tests only: allow the network tools to reach the loopback addresses. */
  allowLoopback?: boolean;
}

/** Build the three research tools. Register each on the runtime per run. */
export function makeResearchTools(options: ResearchToolsetOptions): TypedTool[] {
  const allowLoopback = options.allowLoopback ?? false;
  const shared = {
    ...(options.windowBytes !== undefined ? { windowBytes: options.windowBytes } : {}),
    ...(options.allowance !== undefined ? { allowance: options.allowance } : {}),
  };
  const search = makeWebSearchTool({
    capture: options.capture,
    allowLoopback,
    ...(options.refusals !== undefined ? { refusals: options.refusals } : {}),
    ...(options.webSearch ?? {}),
  });
  const allowance = options.allowance;
  // One reader per run: extraction's default limits, the run's own (PB-071).
  const pdfPages = capturedPdfReader(options.workspaceRoot);
  return [
    makeReadWorkspaceTool(options.workspaceRoot, {
      ...(options.read ?? {}),
      ...shared,
      pdfPages,
    }),
    allowance === undefined
      ? search
      : {
          ...search,
          // Search results are already bounded (20 results); they still
          // count against the launch's reply room.
          async execute(raw: unknown) {
            const output = await search.execute!(raw);
            allowance.spend(conversationBytesOf(output));
            return output;
          },
        },
    makeWebFetchTool({
      capture: options.capture,
      allowLoopback,
      ...(options.refusals !== undefined ? { refusals: options.refusals } : {}),
      ...(options.webFetch ?? {}),
      ...shared,
      pdfPages,
    }),
  ];
}
