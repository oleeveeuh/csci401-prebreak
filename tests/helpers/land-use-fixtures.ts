/**
 * Shared setup for the PB-032 tests: a stakeholder workspace with a PB-024
 * location artifact, the real PB-028 and PB-029 stages run over their
 * fictional fixtures, and a synthetic (model-free) land-use result shaped
 * the way the validator expects.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConflictRecord, OpenQuestion } from '../../src/schemas/evidence.js';
import { parseResearchPacket } from '../../src/schemas/research-packet.js';
import {
  searchCodesAndStatutes,
  type CodeStatuteOutcome,
  type CodeStatuteResolver,
  type RelatedJurisdiction,
} from '../../src/orchestration/code-statute-search.js';
import { buildDocumentManifestFromDocuments } from '../../src/orchestration/document-manifest.js';
import {
  landUseAssignmentHash,
  type LandUseAssignment,
  type LandUseResult,
} from '../../src/orchestration/land-use.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import { normalizeSubjectLocation } from '../../src/orchestration/subject-location.js';
import {
  lookupZoningPlanning,
  type ZoningPlanningOutcome,
  type ZoningPlanningResolver,
} from '../../src/orchestration/zoning-planning.js';
// @ts-expect-error plain ESM
import { fixtureJurisdictionResolver } from '../../scripts/fixture-jurisdictions.mjs';
// @ts-expect-error plain ESM
import { fixtureZoningResolver } from '../../scripts/fixture-zoning.mjs';
// @ts-expect-error plain ESM
import { fixtureCodeStatuteResolver } from '../../scripts/fixture-code-statute.mjs';

export const RETRIEVED_ON = '2026-10-29' as const;
export const PRODUCED_AT = '2026-11-01' as const;
export const now = () => new Date(`${RETRIEVED_ON}T12:00:00Z`);

/** The zoning fixture's "found" subject; other APNs select its other modes. */
export const FOUND_APN = '0123-456-789';

export const DEFAULT_FIELDS = [
  'land_use.base_zoning_code',
  'land_use.overlay_zones',
  'standards.max_height',
  'standards.min_lot_area',
];

export type LookupWorkspace = {
  ws: string;
  taskId: string;
  locationPath: string;
  requestedFieldIds: string[];
};

const roots: string[] = [];

/** Call from afterEach. */
export function cleanupLookupWorkspaces(): void {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
}

export async function prepareLookupWorkspace(
  taskId: string,
  options: { apn?: string; requestedFieldIds?: string[] } = {},
): Promise<LookupWorkspace> {
  const bundle = mkdtempSync(join(tmpdir(), 'prebreak-land-use-'));
  roots.push(bundle);
  const requestedFieldIds = options.requestedFieldIds ?? DEFAULT_FIELDS;
  const request = {
    version: 1,
    taskId,
    objective: 'Synthetic PB-032 fixture',
    subject: {
      apn: options.apn ?? FOUND_APN,
      address: '100 Main Street, Example, CA 90000',
      jurisdiction: 'City of Example',
      county: 'Example County',
      state: 'CA',
    },
    projectContext: { developmentIntent: 'Four single-family homes' },
    requestedFieldIds,
    existingFindings: [],
    documents: [],
  };
  const built = buildDocumentManifestFromDocuments({ taskId, documents: [] }, bundle);
  if (!built.ok) throw new Error(JSON.stringify(built));
  const ws = initializeStakeholderWorkspace(request, built.manifest, bundle);
  if (!ws.ok) throw new Error(JSON.stringify(ws));
  const location = await normalizeSubjectLocation(ws.workspacePath, taskId, {
    resolver: fixtureJurisdictionResolver({ mode: 'resolved' }),
    retrievedOn: RETRIEVED_ON,
    now,
  });
  return { ws: ws.workspacePath, taskId, locationPath: location.relativePath, requestedFieldIds };
}

export function runZoning(w: LookupWorkspace): Promise<ZoningPlanningOutcome> {
  return lookupZoningPlanning(w.ws, w.taskId, {
    resolver: fixtureZoningResolver() as ZoningPlanningResolver,
    locationPath: w.locationPath,
    retrievedOn: RETRIEVED_ON,
    now,
  });
}

export function runLaw(
  w: LookupWorkspace,
  options: { mode?: string; relatedJurisdictions?: RelatedJurisdiction[] } = {},
): Promise<CodeStatuteOutcome> {
  return searchCodesAndStatutes(w.ws, w.taskId, {
    resolver: fixtureCodeStatuteResolver({ mode: options.mode }) as CodeStatuteResolver,
    locationPath: w.locationPath,
    retrievedOn: RETRIEVED_ON,
    now,
    ...(options.relatedJurisdictions ? { relatedJurisdictions: options.relatedJurisdictions } : {}),
  });
}

/** The sphere-of-influence city whose prezoning rule the law fixture's "related" mode returns. */
export const NEIGHBORTON: RelatedJurisdiction = {
  name: 'City of Neighborton',
  level: 'city',
  reason: 'sphere-of-influence city for annexation',
};

export function assignmentOptions(
  w: LookupWorkspace,
  fieldId: string,
  extra: Record<string, unknown> = {},
) {
  return {
    fieldId,
    packetId: `packet-${fieldId}`,
    producedAt: PRODUCED_AT,
    task: {
      taskId: w.taskId,
      question: `What does the governing law provide for ${fieldId}?`,
      createdAt: PRODUCED_AT,
    },
    ...extra,
  };
}

/** A model-free result that echoes the assignment exactly; the status and value are the caller's. */
export function syntheticResult(
  a: LandUseAssignment,
  overrides: {
    resolutionStatus?: 'evidenced' | 'conflicting' | 'unavailable';
    value?: string;
    conflicts?: ConflictRecord[];
    openQuestions?: OpenQuestion[];
    inputLimitations?: string[];
    requiresLegalCounsel?: boolean;
  } = {},
): LandUseResult {
  const sources = [
    ...new Map(a.evidence.map((item) => [item.source.sourceId, item.source])).values(),
  ];
  return {
    assignmentSha256: landUseAssignmentHash(a),
    assessments: a.evidence.map((item) => item.assessment),
    requiresLegalCounsel: overrides.requiresLegalCounsel ?? false,
    packet: parseResearchPacket({
      packetVersion: 1,
      packetId: a.packetId,
      task: a.task,
      catalogRowId: a.task.catalogRowId,
      ...(overrides.value !== undefined ? { value: overrides.value } : {}),
      resolutionStatus: overrides.resolutionStatus ?? 'evidenced',
      proposedFacts: a.evidence.map((item) => item.fact),
      sources,
      supportingPassages: a.evidence.map(({ fact }) => ({
        factId: fact.factId,
        sourceId: fact.sourceId,
        passage: fact.supportingPassage,
        locator: fact.supportingLocator,
      })),
      conflicts: overrides.conflicts ?? [],
      openQuestions: overrides.openQuestions ?? [],
      limitations: {
        toolLimitations: a.lookupLimitations,
        inputLimitations: overrides.inputLimitations ?? [],
      },
      usage: { toolCalls: 0, elapsedMs: 0 },
      producedAt: a.producedAt,
    }),
  };
}
