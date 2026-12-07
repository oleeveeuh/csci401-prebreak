/**
 * PB-066: the dispatcher that maps each requested field to its real agent.
 *
 * The demonstration Lead launched a placeholder specialist with the tool
 * list ['read'] for every field. The dispatcher replaces that launch with
 * the real agent the plan's role table routes to: a per-domain system
 * prompt (what this agent researches, which sources count, what the reply
 * must be), that agent's tool allowlist (the PB-063 research tools, real
 * since PB-062's loop), and the typed ResearchPacket the Lead's
 * `acceptPacket` already validates. The role stays the policy-checked
 * launch role; the tools must be within the role's policy or the
 * delegation guard refuses the launch.
 *
 * PB-069: every launch carries all six loop bounds (lead-launch-limits.ts),
 * each lowered to what the ONE run budget has left, so a launch's cost
 * bound fits inside the run ceiling. `makeAgentDispatch` binds the run's
 * budget, the review holdback, and the tools' reply allowance; a launch the
 * runtime refuses before sending anything because of how the run is wired
 * (a missing bound, no registered tool, a role-policy mismatch) is thrown
 * as a LeadConfigurationError, which stops the run instead of reading as a
 * spent budget.
 */
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import {
  DelegationError,
  HarnessRuntimeError,
  PermissionDeniedError,
  RunBudgetRefusal,
  type HarnessRuntime,
  type SubagentLimits,
  type SubagentResult,
} from '../harness/types.js';
import { LEAD_ROLE } from '../harness/tool-permissions.js';
import { ClaudeRequestError, claudeToolDefinitions } from '../harness/claude-adapter.js';
import type { ClaudeModel } from '../harness/claude-config.js';
import { DelegationRejectedError, launchSpecialist } from './delegation-guard.js';
import type { LeadPlan, LeadStep, SpecialistRole } from '../schemas/workspace-lead.js';
import { ResolutionStatus } from '../schemas/evidence.js';
import { getField } from '../schemas/field-catalog.js';
import type { ResearchRequest } from '../schemas/research-request.js';
import type { ResearchPacket } from '../schemas/research-packet.js';
import type { LeadState } from './lead-state.js';
import type { FetchRefusalRecorder } from './fetch-refusals.js';
import type { ReplyAllowance } from '../tools/text-window.js';
import {
  LEAD_DEFAULT_MODEL,
  LEAD_LAUNCH,
  LEAD_RUNTIME,
  launchLimits,
  turnReserveUsd,
} from './lead-launch-limits.js';
import type { LeadRunBudget } from './lead-run-budget.js';

/** The real tools each specialist role may use, within its policy. */
export const AGENT_TOOLS: Readonly<Record<SpecialistRole, readonly string[]>> = {
  // Scouts research the public web and read the workspace's own documents.
  'zoning-scout': ['read', 'web_search', 'web_fetch'],
  'document-scout': ['read', 'web_search', 'web_fetch'],
  // The analyst synthesizes over the workspace's saved material.
  analyst: ['read'],
};

/**
 * Where parcel-level public data usually is when a page does not show it.
 * The first paid runs ended fields as requires-document after fetching only
 * a map viewer's empty loading page.
 */
const PARCEL_DATA_GUIDANCE =
  'Your working room is small: every tool reply counts against one ' +
  'conversation of about 32 KB, so spend it carefully. Search at most twice; ' +
  'search results are large. Parcel data is often behind a map viewer, and ' +
  'fetching the viewer returns only its loading page. Find the ArcGIS REST ' +
  'service behind it instead (a URL containing /rest/services/ and MapServer ' +
  "or FeatureServer). Read a service's layer list (MapServer?f=json) once and " +
  'pick the layer by its name and fields: a zoning-district layer has a zone ' +
  'code field, unlike a county-boundary layer. Query with f=json, ' +
  'returnGeometry=false, and outFields naming only the fields you need. Find ' +
  'the parcel by its number (county systems often write an APN without ' +
  'dashes). To get a point inside the parcel, query it with ' +
  'returnExtentOnly=true: the reply is its bounding box in a few hundred ' +
  'bytes. Use the box center as the point, and pass the same spatial ' +
  'reference (inSR) when you query the other layer with ' +
  'geometryType=esriGeometryPoint. Never guess coordinates. For flood zones, ' +
  "FEMA's National Flood Hazard Layer is an ArcGIS REST service. Ordinances " +
  'are often published per chapter or article; fetch the chapter that holds ' +
  'the district standards. Use parallel tool calls when they are independent.';

/** The system prompt per specialist role: the agent's own instructions,
 * not a demonstration placeholder. */
export const AGENT_PROMPTS: Readonly<Record<SpecialistRole, string>> = {
  'zoning-scout':
    'You are the zoning research scout. You research zoning, land-use, ' +
    'development-standards, and physical-condition questions for one parcel: ' +
    'read the task workspace documents with `read`, and consult public ' +
    'jurisdiction sources with `web_search` and `web_fetch` when the saved ' +
    'documents do not answer the question. Cite the exact source and locator ' +
    'for every fact. Never invent a source, value, or date; when the ' +
    'question is unanswered, say so with the honest resolution status. A ' +
    'site that refuses a fetch (a 403 or a blocked download) is never ' +
    "worked around — no pretending to be a browser, no ignoring a site's " +
    'access rules; report the honest status instead. ' +
    PARCEL_DATA_GUIDANCE,
  'document-scout':
    'You are the document research scout. You answer parcel, ownership, ' +
    'assessment, transfer, title, and history questions from the task ' +
    'workspace documents with `read`, and from public assessor or recorder ' +
    'pages found with `web_search` and `web_fetch`. Cite the exact source ' +
    'and locator for every fact. Never invent a source, value, or date; ' +
    'when the question is unanswered, say so with the honest resolution ' +
    'status. A site that refuses a fetch (a 403 or a blocked download) is ' +
    'never worked around — no pretending to be a browser, no ignoring a ' +
    "site's access rules; report the honest status instead. " +
    PARCEL_DATA_GUIDANCE,
  analyst:
    'You are the research analyst. You synthesize one field from the task ' +
    'workspace with `read` and from evidence already gathered there. State ' +
    'exactly what the saved material supports and cite the source and ' +
    'locator for every fact. Never invent a source, value, or date; when ' +
    'the question is unanswered, say so with the honest resolution status.',
};

/** Everything the dispatcher needs to run one real agent launch. */
export interface LeadDispatchInput {
  runtime: HarnessRuntime;
  state: LeadState;
  plan: LeadPlan;
  step: LeadStep;
  /** The wall clock this launch may use: the ONE run budget's remainder. */
  maxElapsedMs: number;
}

/** Runs the field's real agent and returns its reply for the Lead to accept. */
export type LeadDispatch = (input: LeadDispatchInput) => Promise<SubagentResult>;

/** The per-field task text: the field, the jurisdictions, the readable
 * documents, and the exact reply contract. */
/** The packet's task identity: one assignment per field delegation. Ids
 * cap at 128 characters, so a long composite falls back to a hash suffix —
 * deterministic, and still unique per task/field pair (PB-066 review). */
export function packetTaskId(taskId: string, fieldId: string): string {
  const composite = `${taskId}:${fieldId}`;
  if (composite.length <= 128) return composite;
  const digest = createHash('sha256').update(composite).digest('hex').slice(0, 16);
  return `${taskId.slice(0, 128 - digest.length - 1)}:${digest}`;
}

export function realAgentTask(
  state: Pick<LeadState, 'taskId' | 'request'> & Partial<Pick<LeadState, 'packets'>>,
  plan: Pick<LeadPlan, 'jurisdictions' | 'availableDocumentIds'>,
  step: Pick<LeadStep, 'fieldId'>,
): string {
  const field = step.fieldId;
  return [
    `Research one site-dossier field for task ${state.taskId}.`,
    `Field: ${field}.`,
    ...fieldValueLines(field),
    ...propertyLines(state.request),
    ...earlierFindingLines(state.packets ?? [], field),
    `Jurisdictions: ${plan.jurisdictions.join(', ')}.`,
    plan.availableDocumentIds.length > 0
      ? `Readable documents: ${plan.availableDocumentIds.join(', ')}.`
      : 'Readable documents: none. If you have web_search and web_fetch, find and fetch public ' +
        'sources for this field before you reply; the property input is a lead, not a source.',
    // Run 6 lost six fields to launches that answered in one turn with no
    // tool call: "Reply with only one JSON object" read as "answer now".
    'First research with your tools. When you are done, your final message is only one JSON ' +
      'object: no prose before or after it and no code fence. The Lead ' +
      'fills packetVersion, packetId, task, usage, producedAt, and supportingPassages (from your ' +
      'facts), so leave them out. Shape:',
    packetReplyShape(field),
    `resolutionStatus is one of ${RESOLUTION_STATUSES.map((s) => `"${s}"`).join(', ')}. ` +
      '"evidenced" needs value, at least one proposed fact, and the source it cites; ' +
      '"not-found" and "not-applicable" carry no value; "requires-document" needs an open ' +
      'question naming the document; "not-researched" only if your tools were missing or failed. ' +
      'Use the honest ' +
      'status. Do not invent sources or values. Leave out keys you have nothing for.',
    CITATION_INSTRUCTIONS,
  ].join('\n');
}

const RESOLUTION_STATUSES = ResolutionStatus.options;
const PROPERTY_CONTEXT_MAX_CHARS = 4000;

/** How to write value for each value kind, so code can type and verify it. */
const VALUE_RULES: Readonly<Record<string, string>> = {
  number:
    'value is the number alone, digits only, as the passage gives it (for example "20"), ' +
    "with no unit or words; give the unit in the fact's normalizedValue " +
    '{"numeric":20,"unit":"feet"}.',
  list:
    'value is a JSON array of strings written as one string (for example ' +
    JSON.stringify(JSON.stringify(['Crop production', 'Single-family dwelling'])) +
    '); every item is copied from a cited passage.',
  text:
    'value is the text exactly as the cited passage writes it, with nothing added. From a ' +
    'map-service reply, value is the attribute value alone (for example X from ' +
    '"FLD_ZONE":"X"), never the key or quotes.',
  boolean: 'value is "true" or "false".',
  date: 'value is the date as YYYY-MM-DD.',
};

/**
 * The field's label and value kind, and how to write its value. The first
 * full paid run lost answers that were right because value carried
 * commentary ("80.0 acres (LOT_AREA, ...)") that code cannot type or find
 * in the passage.
 */
function fieldValueLines(field: string): string[] {
  const entry = getField(field);
  if (entry === undefined) return [];
  // The standards normalizer types these fields only from a number with its
  // unit, and verification needs the packet's value inside a fact's value
  // and the fact's value inside its passage. Copying the number and unit as
  // the ordinance writes them ("(35) feet" from "thirty-five (35) feet")
  // satisfies all three; bare "35" (run 3) did not type, and "35 feet" with
  // a fact of "35" (run 4) typed but did not verify.
  if (FEET_FIELDS.has(field)) {
    return [
      `Label: ${entry.label}. Value kind: ${entry.valueKind}.`,
      'value is the number and its unit copied exactly from the passage, with nothing else ' +
        '(for example "(35) feet" from "thirty-five (35) feet", or "35 ft." from "35 ft."). ' +
        "The packet's value is the same string as one proposed fact's value, and that fact's " +
        'supportingPassage contains it; that fact (not the packet) carries normalizedValue ' +
        '{"numeric":35,"unit":"feet"}. ' +
        'Put caveats and scope notes in limitations.inputLimitations, never in value.',
    ];
  }
  return [
    `Label: ${entry.label}. Value kind: ${entry.valueKind}.`,
    `${VALUE_RULES[entry.valueKind] ?? VALUE_RULES['text']!} ` +
      (entry.valueKind === 'list'
        ? "Give each item its own proposed fact: the fact's value is the item, and its " +
          'supportingPassage contains it. '
        : "The packet's value is the same string as one proposed fact's value, and that " +
          "fact's supportingPassage contains it. ") +
      'Put caveats and scope notes (for example, which parcels you checked) in ' +
      'limitations.inputLimitations, never in value.',
  ];
}
const FEET_FIELDS: ReadonlySet<string> = new Set([
  'standards.front_setback',
  'standards.side_setback',
  'standards.rear_setback',
  'standards.max_height',
]);
const EARLIER_FINDINGS_MAX_CHARS = 2000;

/**
 * What other specialists already found in this run, as leads: a setback
 * depends on the zone another field found, and a flood query needs the
 * parcel another field located. Each field is still cited from the
 * specialist's own sources.
 */
function earlierFindingLines(
  packets: readonly { packet: ResearchPacket }[],
  field: string,
): string[] {
  const latest = new Map<string, ResearchPacket>();
  for (const { packet } of packets) {
    const id = packet.catalogRowId;
    if (id === undefined || id === field || packet.value === undefined) continue;
    if (packet.resolutionStatus !== 'evidenced' && packet.resolutionStatus !== 'derived') continue;
    latest.set(id, packet);
  }
  if (latest.size === 0) return [];
  const lines = [
    'Found earlier in this run by other specialists. These are leads, not evidence: confirm ' +
      'anything you use from a source you fetch, and cite that source.',
  ];
  let used = lines[0]!.length;
  for (const [id, packet] of latest) {
    const url = packet.sources.find((source) => source.url !== undefined)?.url;
    const line = `- ${id} = ${packet.value!.slice(0, 200)}${url !== undefined ? ` (from ${url})` : ''}`;
    if (used + line.length > EARLIER_FINDINGS_MAX_CHARS) break;
    lines.push(line);
    used += line.length;
  }
  return lines;
}

/**
 * Which property the field is about: the request's subject and project
 * notes. Without them a specialist cannot tell which parcel to research.
 */
function propertyLines(
  request: Pick<ResearchRequest, 'objective' | 'subject' | 'projectContext'>,
): string[] {
  const context = request.projectContext;
  const lines = [
    `Property: ${JSON.stringify(request.subject)}.`,
    `Objective: ${request.objective}`,
    ...(context.developmentIntent !== undefined
      ? [`Development intent: ${context.developmentIntent}`]
      : []),
    ...(context.notes ?? []).map((note) => `Note: ${note}`),
  ];
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length > PROPERTY_CONTEXT_MAX_CHARS) break;
    kept.push(line);
    used += line.length;
  }
  return kept;
}

/** The reply's keys with placeholder values, as one line of JSON. */
function packetReplyShape(field: string): string {
  return JSON.stringify({
    catalogRowId: field,
    resolutionStatus: '<status>',
    value: '<the value, when there is one>',
    proposedFacts: [
      {
        factId: 'f1',
        value: '<value>',
        supportingPassage: '<words copied from one line>',
        supportingLocator: '<locatorPrefix + line:<n>>',
        sourceId: '<sourceId>',
        claimType: 'document-extract',
        derivation: 'source-extracted-value',
      },
    ],
    sources: ['<sourceId of each captured page you cite>'],
    limitations: { inputLimitations: ['<caveats and scope notes>'] },
    openQuestions: [
      {
        questionId: `${field}:q1`,
        question: '<what is unanswered>',
        blocker: '<why>',
        requestedDocuments: ['<document that would answer it>'],
        raisedAt: '<YYYY-MM-DD>',
      },
    ],
  });
}

/**
 * How to cite a page fetched with web_fetch so that the Lead accepts the
 * packet and claim verification confirms it (PB-069). The tool reply's
 * `captured.cite` carries the exact source record and locator prefix; a
 * PDF's page is cited by the reply's `pdf.locator` (PB-071).
 */
export const CITATION_INSTRUCTIONS =
  'To cite a page you fetched: list captured.cite.source.sourceId from the web_fetch reply in ' +
  "the packet's sources (the Lead adds the full record). For each fact: sourceId is that " +
  "source's sourceId; " +
  'supportingLocator is captured.cite.locatorPrefix followed by "line:<n>", where <n> is the ' +
  'line number shown before the TAB in the tool text; supportingPassage is words copied exactly ' +
  'from that one line, without the number and TAB; value appears inside supportingPassage; ' +
  'claimType "document-extract"; derivation "source-extracted-value". For a PDF, supportingLocator ' +
  'is locatorPrefix followed by pdf.locator ("page:<n>") of the page the text came from, and the ' +
  'passage is copied from one line of that page. Never cite a page you did not fetch.';

/**
 * A launch the runtime refused before anything was sent, because of how the
 * run is wired rather than what it spent: a missing loop bound, no
 * registered tool for the allowlist, a role-policy mismatch, or a delegation
 * rule the dispatcher itself broke. The Lead step undoes the attempt and the
 * driver stops the run with this reason (PB-069).
 */
export class LeadConfigurationError extends Error {
  constructor(
    message: string,
    readonly role: string,
    readonly fieldId: string,
    readonly reason?: unknown,
  ) {
    super(message);
    this.name = 'LeadConfigurationError';
  }
}

/** True for a refusal that names the run's wiring, not its spending. */
export function isConfigurationRefusal(cause: unknown): boolean {
  if (cause instanceof ClaudeRequestError) return false;
  if (cause instanceof HarnessRuntimeError) return cause.kind === 'validation-failed';
  if (cause instanceof PermissionDeniedError || cause instanceof DelegationError) return true;
  // The guard's own pre-launch refusals carry no result; a child that ran
  // and launched agents of its own carries one and is not a wiring error.
  return cause instanceof DelegationRejectedError && cause.result === undefined;
}

/** A launch the provider refused for its credentials (HTTP 401 or 403). */
export function isCredentialFailure(cause: unknown): boolean {
  return cause instanceof HarnessRuntimeError && cause.kind === 'credential-missing';
}

/** Bytes a turn adds beyond the tool replies themselves: the assistant's
 * tool_use and thinking blocks and the tool_result wrappers. An estimate;
 * the adapter still refuses a conversation that overflows. */
export const TURN_OVERHEAD_BYTES = 1_500;

export interface AgentDispatchOptions {
  /** The run's one budget: launch bounds are sized from what it has left,
   * and each launch is counted on it. */
  runBudget?: LeadRunBudget;
  /** The model the runtime uses (for the first-turn reservation). */
  model?: ClaudeModel;
  /** Kept back from research for the final support review. */
  holdback?: { requests: number; costUsd: number };
  /** The tools' shared reply allowance, reset before every launch. */
  replyAllowance?: ReplyAllowance;
  /** The refusal recorder, told which launch each fetch belongs to
   * (PB-076): begun before the launch, ended after it either way. */
  refusals?: FetchRefusalRecorder;
  /** A last-word edit of the task text before the launch (PB-076: the
   * follow-up pass appends how to cite hand-supplied documents). */
  taskDecorator?: (task: string) => string;
  /** Override the per-launch bounds (tests of a mis-wired run only). */
  limitsOverride?: (limits: SubagentLimits) => SubagentLimits;
}

/** The launch request one step makes (also printed by the dry run). */
export function agentLaunchRequest(
  state: Pick<LeadState, 'taskId' | 'request'> & Partial<Pick<LeadState, 'packets'>>,
  plan: Pick<LeadPlan, 'jurisdictions' | 'availableDocumentIds'>,
  step: Pick<LeadStep, 'fieldId' | 'role'>,
  limits: SubagentLimits,
) {
  const role = step.role;
  return {
    role,
    systemPrompt: AGENT_PROMPTS[role],
    task: realAgentTask(state, plan, step),
    delegationDepth: 1,
    toolAllowlist: AGENT_TOOLS[role],
    limits,
  };
}

/** The UTF-8 bytes of a launch's first turn, as the adapter measures it. */
export function firstTurnBytes(
  runtime: Pick<HarnessRuntime, 'tools'>,
  request: { systemPrompt: string; task: string; toolAllowlist: readonly string[] },
): number {
  let tools: unknown[] = [];
  try {
    tools = claudeToolDefinitions(
      runtime.tools.filter((tool) => request.toolAllowlist.includes(tool.name)),
    );
  } catch {
    // An unrepresentable schema fails the launch itself, as configuration.
  }
  return Buffer.byteLength(
    request.systemPrompt +
      JSON.stringify([{ role: 'user', content: request.task }]) +
      JSON.stringify(tools),
    'utf8',
  );
}

/**
 * The real agent for one step's role, bound to the run: its own prompt and
 * tools — each within the role's policy allowlist, which the delegation
 * guard re-checks — every loop bound (sized from the run budget when one is
 * bound), and configuration refusals classified (PB-069).
 */
export function makeAgentDispatch(options: AgentDispatchOptions = {}): LeadDispatch {
  return async (input) => {
    const { runtime, state, plan, step, maxElapsedMs } = input;
    const model = options.model ?? LEAD_DEFAULT_MODEL;
    const draft = agentLaunchRequest(state, plan, step, { ...LEAD_LAUNCH });
    if (options.taskDecorator !== undefined) {
      draft.task = options.taskDecorator(draft.task);
    }
    const baseBytes = firstTurnBytes(runtime, draft);
    let limits: SubagentLimits = {
      ...LEAD_LAUNCH,
      maxElapsedMs: Math.max(1, Math.min(LEAD_LAUNCH.maxElapsedMs, Math.floor(maxElapsedMs))),
    };
    const budget = options.runBudget;
    if (budget !== undefined) {
      const remaining = budget.remaining();
      const holdback = options.holdback ?? { requests: 0, costUsd: 0 };
      const sized = launchLimits({
        costUsd: remaining.maxEstimatedCostUsd - holdback.costUsd,
        requests: budget.requestsLeft() - holdback.requests,
        elapsedMs: Math.min(maxElapsedMs, remaining.maxElapsedMs),
        firstTurnUsd: turnReserveUsd(model, baseBytes, LEAD_LAUNCH.maxOutputTokens),
      });
      if (sized === undefined) {
        // Nothing was sent and nothing is mis-wired: the run cannot pay for
        // one more turn. The driver checks this before each step; reaching
        // it here reads as exhaustion, never as configuration.
        throw new RunBudgetRefusal(
          'the run budget cannot pay for another launch; nothing was sent',
        );
      }
      limits = sized;
    }
    if (options.limitsOverride !== undefined) limits = options.limitsOverride(limits);
    options.replyAllowance?.reset(
      LEAD_RUNTIME.maxInputBytes - baseBytes - TURN_OVERHEAD_BYTES * (limits.maxRequests ?? 1),
    );
    // PB-076: every fetch this launch makes is stamped with the field,
    // attempt, role, and execution id (the Lead step's convention).
    const attempt = step.attempts;
    options.refusals?.beginLaunch({
      fieldId: step.fieldId,
      attempt,
      role: step.role,
      executionId: `lead:${step.fieldId}:attempt-${attempt}`,
    });
    const before = budget?.requests ?? 0;
    try {
      const result = await launchSpecialist(runtime, LEAD_ROLE, {
        ...draft,
        limits,
        // PB-074: the launch's execution id (the Lead step's own convention),
        // so the runtime's turn and tool-call observations nest under this
        // launch's span in a trace. Never sent to the provider.
        loopTag: `lead:${input.step.fieldId}:attempt-${input.step.attempts}`,
      });
      budget?.noteLaunch(budget.requests > before);
      return result;
    } catch (cause) {
      const sent = budget !== undefined && budget.requests > before;
      budget?.noteLaunch(sent);
      // A refused key fails every later launch the same way, so the run
      // stops on the first one instead of spending a launch per field.
      if (isCredentialFailure(cause)) {
        throw new LeadConfigurationError(
          `the ${step.role} launch for ${step.fieldId} was refused because the API key was not accepted; check ANTHROPIC_API_KEY`,
          step.role,
          step.fieldId,
          cause,
        );
      }
      if (!sent && isConfigurationRefusal(cause)) {
        const detail = cause instanceof Error ? cause.message : String(cause);
        throw new LeadConfigurationError(
          `the ${step.role} launch for ${step.fieldId} was refused before anything was sent: ${detail}`,
          step.role,
          step.fieldId,
          cause,
        );
      }
      throw cause;
    } finally {
      options.refusals?.endLaunch();
    }
  };
}

/** The real agent for one step's role with every loop bound and no run
 * budget bound (tests, and callers that size nothing). This is what
 * replaces the demonstration launch (PB-066). */
export const realAgentDispatch: LeadDispatch = makeAgentDispatch();
