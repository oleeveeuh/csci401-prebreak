/**
 * Shared test helpers for the Workspace Lead (PB-016): a real PB-010
 * workspace, minimal valid Research Packets, and a scripted HarnessRuntime
 * whose specialist replies each test chooses.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type {
  HarnessRunResult,
  HarnessRuntime,
  RuntimePermissionConfig,
  SubagentRequest,
  SubagentResult,
  ToolDenialRecord,
  TypedTool,
} from '../../src/harness/types.js';
import { HARNESS_PACKAGE_NAME, HARNESS_PINNED_VERSION } from '../../src/harness/profile-config.js';
import { buildDocumentManifestFromDocuments } from '../../src/orchestration/document-manifest.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import type { ResearchPacket } from '../../src/schemas/research-packet.js';
import { ResearchRequest } from '../../src/schemas/research-request.js';

export const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));
export const sponsorRequest = () =>
  ResearchRequest.parse(readJson('examples/sponsor/input.example.json'));

/** Temporary roots under the OS temp directory, removed by cleanupRoots(). */
export function tempRoots(prefix: string) {
  const roots: string[] = [];
  return {
    newRoot(): string {
      const path = mkdtempSync(join(tmpdir(), prefix));
      roots.push(path);
      return path;
    },
    cleanupRoots(): void {
      for (const path of roots.splice(0)) {
        const rel = relative(resolve(tmpdir()), resolve(path));
        if (isAbsolute(rel) || !rel.startsWith(prefix) || /[\\/]/.test(rel)) {
          throw new Error('unsafe test cleanup');
        }
        rmSync(path, { recursive: true, force: true });
      }
    },
  };
}

/** A real PB-010 workspace; the request's documents are absent, so PB-009 marks them unavailable. */
export function stakeholderWorkspace(
  newRoot: () => string,
  request: ResearchRequest = sponsorRequest(),
): string {
  const manifest = buildDocumentManifestFromDocuments(
    {
      taskId: request.taskId,
      documents: request.documents.map(({ id, name, path }) => ({ id, name, path })),
    },
    newRoot(),
  );
  if (!manifest.ok) throw new Error('manifest build failed');
  const workspace = initializeStakeholderWorkspace(request, manifest.manifest, newRoot());
  if (!workspace.ok) throw new Error('workspace initialization failed');
  return workspace.workspacePath;
}

export type PacketStatus =
  'evidenced' | 'not-found' | 'unavailable' | 'requires-document' | 'not-researched';

const AT = '2026-10-17T00:00:00.000Z';

/** A minimal Research Packet for one field that passes validateResearchPacket. */
export function packetFor(
  fieldId: string,
  status: PacketStatus,
  options: { questionId?: string } = {},
): ResearchPacket {
  const base: ResearchPacket = {
    packetVersion: 1,
    packetId: `packet-${fieldId}-${status}`,
    task: {
      taskId: `task-${fieldId}`,
      catalogRowId: fieldId,
      question: `Research ${fieldId}`,
      jurisdictions: ['City of Example'],
      assignedRole: 'document-scout',
      createdAt: AT,
    },
    catalogRowId: fieldId,
    resolutionStatus: status,
    proposedFacts: [],
    sources: [],
    supportingPassages: [],
    conflicts: [],
    authoritiesSearched: [],
    openQuestions: [],
    limitations: { toolLimitations: ['scripted test packet'], inputLimitations: [] },
    usage: { toolCalls: 1, elapsedMs: 10 },
    producedAt: AT,
  };
  if (status === 'evidenced') {
    return {
      ...base,
      value: 'example value',
      sources: [
        {
          sourceId: 'src-1',
          citation: 'Example County records',
          publisher: 'Example County',
          authority: 'agency-database',
          retrievedOn: AT,
        },
      ],
      proposedFacts: [
        {
          factId: 'fact-1',
          value: 'example value',
          supportingPassage: 'example value appears in the record',
          sourceId: 'src-1',
          claimType: 'document-extract',
          derivation: 'direct-source-quotation',
        },
      ],
    };
  }
  if (status === 'requires-document') {
    return {
      ...base,
      openQuestions: [
        {
          questionId: options.questionId ?? `q-${fieldId}`,
          question: `Which document records ${fieldId}?`,
          blocker: 'the needed document was not supplied',
          requestedDocuments: ['title report'],
          raisedAt: AT,
        },
      ],
    };
  }
  return base;
}

/** What the scripted specialist does for one delegation. */
export type ScriptedReply =
  | {
      packet: ResearchPacket;
      toolCalls?: number;
      /** Measured elapsed time; defaults to 10ms (PB-035 uses it to prove usage never enters packet identity). */
      elapsedMs?: number;
      /** Agents the specialist launched itself, as the harness would report them (PB-017). */
      childSessionIds?: string[];
    }
  | { text: string }
  | { error: string };

/**
 * A HarnessRuntime whose subagent replies come from `reply`. It records each
 * delegation and enforces the same one-level depth rule as the real adapter.
 */
export class ScriptedRuntime implements HarnessRuntime {
  readonly info = {
    packageName: HARNESS_PACKAGE_NAME,
    packageVersion: HARNESS_PINNED_VERSION,
    profile: 'scripted-test',
  };
  readonly delegations: SubagentRequest[] = [];
  private started = false;

  constructor(
    readonly workspaceRoot: string,
    private readonly reply: (request: SubagentRequest, index: number) => ScriptedReply,
  ) {}

  get tools(): readonly TypedTool[] {
    return [];
  }

  async start(): Promise<void> {
    this.started = true;
  }

  registerTool(): void {}

  configurePermissions(_config: RuntimePermissionConfig): void {}

  get denials(): readonly ToolDenialRecord[] {
    return [];
  }

  async run(): Promise<HarnessRunResult> {
    throw new Error('the Lead does not call run()');
  }

  async launchSubagent(request: SubagentRequest): Promise<SubagentResult> {
    if (!this.started) throw new Error('scripted runtime is not started');
    if (request.delegationDepth !== 1) throw new Error('delegation depth must be 1');
    this.delegations.push(request);
    const scripted = this.reply(request, this.delegations.length - 1);
    if ('error' in scripted) throw new Error(scripted.error);
    const finalText = 'text' in scripted ? scripted.text : JSON.stringify(scripted.packet);
    return {
      finalText,
      structured: undefined,
      sessionId: `scripted-${this.delegations.length}`,
      childSessionIds: 'packet' in scripted ? (scripted.childSessionIds ?? []) : [],
      usage: {
        toolCalls: 'packet' in scripted ? (scripted.toolCalls ?? 1) : 0,
        elapsedMs: 'packet' in scripted ? (scripted.elapsedMs ?? 10) : 10,
      },
    };
  }

  async callTool(_request: {
    role: string;
    tool: string;
    input: unknown;
    sessionId?: string;
  }): Promise<never> {
    throw new Error('the Lead does not call callTool()');
  }

  async close(): Promise<void> {}
}

/** The field ID a delegation was for, read from the task text. */
export function delegatedField(request: SubagentRequest): string {
  const match = /catalogRowId is "([^"]+)"/.exec(request.task);
  if (match === null) throw new Error(`no field in task: ${request.task}`);
  return match[1]!;
}
