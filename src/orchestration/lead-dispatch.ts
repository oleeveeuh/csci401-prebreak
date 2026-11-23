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
 * One budget note: the dispatcher never sizes limits — the driver passes
 * the remaining wall clock of the ONE run budget.
 */
import { createHash } from 'node:crypto';
import type { HarnessRuntime, SubagentResult } from '../harness/types.js';
import { LEAD_ROLE } from '../harness/tool-permissions.js';
import { launchSpecialist } from './delegation-guard.js';
import type { LeadPlan, LeadStep, SpecialistRole } from '../schemas/workspace-lead.js';
import type { LeadState } from './lead-state.js';

/** The real tools each specialist role may use, within its policy. */
const AGENT_TOOLS: Readonly<Record<SpecialistRole, readonly string[]>> = {
  // Scouts research the public web and read the workspace's own documents.
  'zoning-scout': ['read', 'web_search', 'web_fetch'],
  'document-scout': ['read', 'web_search', 'web_fetch'],
  // The analyst synthesizes over the workspace's saved material.
  analyst: ['read'],
};

/** The system prompt per specialist role: the agent's own instructions,
 * not a demonstration placeholder. */
const AGENT_PROMPTS: Readonly<Record<SpecialistRole, string>> = {
  'zoning-scout':
    'You are the zoning research scout. You research zoning, land-use, ' +
    'development-standards, and physical-condition questions for one parcel: ' +
    'read the task workspace documents with `read`, and consult public ' +
    'jurisdiction sources with `web_search` and `web_fetch` when the saved ' +
    'documents do not answer the question. Cite the exact source and locator ' +
    'for every fact. Never invent a source, value, or date; when the ' +
    'question is unanswered, say so with the honest resolution status.',
  'document-scout':
    'You are the document research scout. You answer parcel, ownership, ' +
    'assessment, transfer, title, and history questions from the task ' +
    'workspace documents with `read`, and from public assessor or recorder ' +
    'pages found with `web_search` and `web_fetch`. Cite the exact source ' +
    'and locator for every fact. Never invent a source, value, or date; ' +
    'when the question is unanswered, say so with the honest resolution status.',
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

export function realAgentTask(state: LeadState, plan: LeadPlan, step: LeadStep): string {
  const field = step.fieldId;
  return [
    `Research one site-dossier field for task ${state.taskId}.`,
    `Field: ${field}.`,
    `Jurisdictions: ${plan.jurisdictions.join(', ')}.`,
    `Readable documents: ${plan.availableDocumentIds.length > 0 ? plan.availableDocumentIds.join(', ') : 'none'}.`,
    'Reply with exactly one JSON Research Packet (packetVersion 1) whose catalogRowId is ' +
      `"${field}" and whose task.taskId is "${packetTaskId(state.taskId, field)}" — one assignment per ` +
      'field delegation. Use resolutionStatus "not-researched" if you did no research, and the ' +
      'honest status otherwise. Do not invent sources or values.',
  ].join('\n');
}

/** The real agent for one step's role: its own prompt, its own tools —
 * each within the role's policy allowlist — and the Lead's typed packet
 * acceptance. This is what replaces the demonstration launch (PB-066). */
export function realAgentDispatch(input: LeadDispatchInput): Promise<SubagentResult> {
  const { runtime, state, plan, step, maxElapsedMs } = input;
  const role = step.role;
  // The delegation guard re-checks every tool against the role's policy at
  // launch; the dispatcher proposes the agent's own toolset.
  const tools = AGENT_TOOLS[role];
  return launchSpecialist(runtime, LEAD_ROLE, {
    role,
    systemPrompt: AGENT_PROMPTS[role],
    task: realAgentTask(state, plan, step),
    delegationDepth: 1,
    toolAllowlist: tools,
    limits: {
      maxElapsedMs: Math.max(1, maxElapsedMs),
      // A complete packet with long cited passages is large; the runtime's
      // own ceiling still bounds it, and the run budget bounds the cost.
      maxOutputTokens: 16_384,
    },
  });
}
