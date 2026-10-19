/**
 * PB-016: load everything the Workspace Lead needs from a stakeholder-research-1
 * workspace (PB-010). The Lead keeps no state in memory between calls, so every
 * call starts here.
 *
 * Loading re-validates what it reads; a workspace is data, not trusted input.
 * Like PB-009, PB-010, and PB-011, it returns a structured result and never
 * throws for validation or filesystem conditions. Its only write is creating
 * PB-011's coverage file when a workspace does not have one yet.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DocumentManifest } from '../schemas/document-manifest.js';
import type { FieldCatalog } from '../schemas/field-catalog.js';
import { fieldCatalog, createRequestedFieldLookup } from '../schemas/field-catalog.js';
import type { FieldCoverage } from '../schemas/field-coverage.js';
import { parseResearchPacket, type ResearchPacket } from '../schemas/research-packet.js';
import {
  parseResearchRequest,
  type ResearchRequest,
  type StructuredIssue,
} from '../schemas/research-request.js';
import { type LeadPlan, OpenQuestionsFile } from '../schemas/workspace-lead.js';
import {
  FIELD_COVERAGE_FILE,
  initializeFieldCoverage,
  readFieldCoverage,
} from './field-coverage.js';
import { checkPlanMatchesState, LEAD_PLAN_FILE, readLeadPlan } from './lead-plan.js';
import { inspectStakeholderWorkspace } from './stakeholder-workspace.js';

/** Where the Lead saves accepted Research Packets, one file per attempt. */
export const LEAD_PACKETS_DIR = 'research/packets';

/** A Research Packet the Lead accepted on an earlier call. */
export interface SavedPacket {
  /** Workspace-relative path of the packet file. */
  file: string;
  packet: ResearchPacket;
}

/** Everything one Lead call works from. */
export interface LeadState {
  workspacePath: string;
  taskId: string;
  request: ResearchRequest;
  manifest: DocumentManifest;
  coverage: FieldCoverage;
  openQuestions: OpenQuestionsFile;
  /** The saved plan; undefined until the first call has planned. */
  plan: LeadPlan | undefined;
  /** Packets accepted on earlier calls, sorted by file name. */
  packets: SavedPacket[];
}

export type LeadStateIssueCode = 'invalid-workspace' | 'invalid-coverage' | 'invalid-state';

export type LeadStateIssue = StructuredIssue & { code: LeadStateIssueCode };

export type LeadStateResult =
  { ok: true; state: LeadState } | { ok: false; errors: LeadStateIssue[] };

export interface LeadStateOptions {
  /** Catalog for validation, domains, and value kinds; PB-005's bundled catalog by default. */
  catalog?: FieldCatalog;
}

const describeCause = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));

const fail = (code: LeadStateIssueCode, path: string, message: string): LeadStateResult => ({
  ok: false,
  errors: [{ code, path: [path], message }],
});

/**
 * Load the Lead's state from an initialized PB-010 workspace: the request,
 * document manifest, field coverage, open questions, and accepted packets.
 * Creates PB-011 coverage on first use.
 */
export function loadLeadState(
  workspacePath: string,
  options: LeadStateOptions = {},
): LeadStateResult {
  const catalog = options.catalog ?? fieldCatalog;
  const coverageOptions = options.catalog === undefined ? {} : { catalog };

  let inspection: ReturnType<typeof inspectStakeholderWorkspace>;
  try {
    inspection = inspectStakeholderWorkspace(workspacePath, createRequestedFieldLookup(catalog));
  } catch (cause) {
    return fail('invalid-workspace', '(workspace)', describeCause(cause));
  }
  if (!inspection.valid || inspection.taskId === undefined) {
    const problems = [...inspection.missing.map((file) => `missing ${file}`), ...inspection.errors];
    return {
      ok: false,
      errors: problems.map((message) => ({
        code: 'invalid-workspace',
        path: ['(workspace)'],
        message,
      })),
    };
  }
  const taskId = inspection.taskId;

  let request: ResearchRequest;
  let manifest: DocumentManifest;
  try {
    request = parseResearchRequest(
      readJson(join(workspacePath, 'inputs/research-request.json')),
      createRequestedFieldLookup(catalog),
    );
    manifest = DocumentManifest.parse(
      readJson(join(workspacePath, 'inputs/document-manifest.json')),
    );
  } catch (cause) {
    // The inspector just accepted these files; a failure here means they changed underneath us.
    return fail('invalid-workspace', 'inputs', describeCause(cause));
  }

  let coverage: FieldCoverage;
  if (!existsSync(join(workspacePath, FIELD_COVERAGE_FILE))) {
    const created = initializeFieldCoverage(workspacePath, coverageOptions);
    if (!created.ok) {
      return {
        ok: false,
        errors: created.errors.map((issue) => ({
          code: 'invalid-coverage',
          path: [FIELD_COVERAGE_FILE, ...issue.path],
          message: issue.message,
        })),
      };
    }
    coverage = created.coverage;
  } else {
    try {
      coverage = readFieldCoverage(workspacePath, coverageOptions);
    } catch (cause) {
      return fail('invalid-coverage', FIELD_COVERAGE_FILE, describeCause(cause));
    }
  }

  const openQuestionsPath = 'plan/open-questions.json';
  let openQuestions: OpenQuestionsFile;
  try {
    const parsed = OpenQuestionsFile.safeParse(readJson(join(workspacePath, openQuestionsPath)));
    if (!parsed.success) {
      return fail(
        'invalid-state',
        openQuestionsPath,
        parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '),
      );
    }
    openQuestions = parsed.data;
  } catch (cause) {
    return fail('invalid-state', openQuestionsPath, describeCause(cause));
  }
  if (openQuestions.taskId !== taskId) {
    return fail('invalid-state', openQuestionsPath, 'open questions task identity mismatch');
  }

  let plan: LeadPlan | undefined;
  try {
    plan = readLeadPlan(workspacePath);
    if (plan !== undefined) checkPlanMatchesState(plan, { taskId, coverage });
  } catch (cause) {
    return fail('invalid-state', LEAD_PLAN_FILE, describeCause(cause));
  }

  const packets: SavedPacket[] = [];
  const packetsDir = join(workspacePath, LEAD_PACKETS_DIR);
  try {
    const names = existsSync(packetsDir)
      ? readdirSync(packetsDir, { withFileTypes: true })
          .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
          .map((entry) => entry.name)
          .sort()
      : [];
    for (const name of names) {
      const file = `${LEAD_PACKETS_DIR}/${name}`;
      try {
        packets.push({ file, packet: parseResearchPacket(readJson(join(workspacePath, file))) });
      } catch (cause) {
        return fail('invalid-state', file, describeCause(cause));
      }
    }
  } catch (cause) {
    return fail('invalid-state', LEAD_PACKETS_DIR, describeCause(cause));
  }

  return {
    ok: true,
    state: { workspacePath, taskId, request, manifest, coverage, openQuestions, plan, packets },
  };
}
