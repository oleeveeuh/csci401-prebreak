/**
 * Shared setup for the PB-034 tests: a stakeholder workspace with a PB-024
 * location artifact, the real PB-027 stage run over its fictional fixture,
 * and a synthetic (model-free) physical-services result shaped the way the
 * validator expects for each PB-027 outcome.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConflictRecord, OpenQuestion } from '../../src/schemas/evidence.js';
import { parseResearchPacket } from '../../src/schemas/research-packet.js';
import { buildDocumentManifestFromDocuments } from '../../src/orchestration/document-manifest.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import { normalizeSubjectLocation } from '../../src/orchestration/subject-location.js';
import {
  lookupSiteServices,
  SERVICES_FIELDS,
  type ServicesResolver,
  type SiteServicesOutcome,
} from '../../src/orchestration/site-services.js';
import {
  distinctServicesValues,
  physicalServicesAssignmentHash,
  physicalServicesSources,
  type PhysicalServicesAssignment,
  type PhysicalServicesResult,
} from '../../src/orchestration/physical-services.js';
import { getField } from '../../src/schemas/field-catalog.js';
// @ts-expect-error plain ESM
import { fixtureJurisdictionResolver } from '../../scripts/fixture-jurisdictions.mjs';
// @ts-expect-error plain ESM
import { fixtureServicesResolver } from '../../scripts/fixture-services.mjs';

export const RETRIEVED_ON = '2026-10-27' as const;
export const PRODUCED_AT = '2026-11-02' as const;

/** Every PB-027 field, so one fixture run answers them all. */
export const ALL_SERVICES_FIELDS = Object.keys(SERVICES_FIELDS);

export type ServicesWorkspace = {
  ws: string;
  taskId: string;
  locationPath: string;
  requestedFieldIds: string[];
};

const roots: string[] = [];

/** Call from afterEach. */
export function cleanupServicesWorkspaces(): void {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
}

export async function prepareServicesWorkspace(
  taskId: string,
  options: { requestedFieldIds?: string[] } = {},
): Promise<ServicesWorkspace> {
  const bundle = mkdtempSync(join(tmpdir(), 'prebreak-physical-services-'));
  roots.push(bundle);
  const requestedFieldIds = options.requestedFieldIds ?? ALL_SERVICES_FIELDS;
  const request = {
    version: 1,
    taskId,
    objective: 'Synthetic PB-034 fixture',
    subject: {
      apn: '0123-456-789',
      address: '100 North Main Street, Example, CA 90000',
      jurisdiction: 'City of Example',
      county: 'Example County',
      state: 'CA',
      coordinates: { lat: 34.0556, lon: -117.1825 },
    },
    projectContext: {},
    requestedFieldIds,
    existingFindings: [],
    documents: [],
  };
  const built = buildDocumentManifestFromDocuments({ taskId, documents: [] }, bundle);
  if (!built.ok) throw new Error(JSON.stringify(built));
  const ws = initializeStakeholderWorkspace(request, built.manifest, bundle);
  if (!ws.ok) throw new Error(JSON.stringify(ws));
  const location = await normalizeSubjectLocation(ws.workspacePath, taskId, {
    resolver: fixtureJurisdictionResolver(),
    retrievedOn: RETRIEVED_ON,
  });
  return { ws: ws.workspacePath, taskId, locationPath: location.relativePath, requestedFieldIds };
}

/** Run the real PB-027 stage over the fixture resolver (or a caller-supplied one). */
export function runServices(
  w: ServicesWorkspace,
  options: { mode?: string; resolver?: ServicesResolver } = {},
): Promise<SiteServicesOutcome> {
  return lookupSiteServices(w.ws, w.taskId, {
    resolver:
      options.resolver ??
      (fixtureServicesResolver({ mode: options.mode ?? 'found' }) as ServicesResolver),
    locationPath: w.locationPath,
    retrievedOn: RETRIEVED_ON,
  });
}

export function assignmentOptions(
  w: ServicesWorkspace,
  fieldId: string,
  extra: Record<string, unknown> = {},
) {
  return {
    fieldId,
    packetId: `packet-${fieldId}`,
    producedAt: PRODUCED_AT,
    task: {
      taskId: w.taskId,
      question: `What does PB-027 report for ${fieldId}?`,
      jurisdictions: ['City of Example', 'Example County', 'CA'],
      createdAt: PRODUCED_AT,
    },
    ...extra,
  };
}

/**
 * A model-free result that answers an assignment exactly as the contract
 * allows for its PB-027 outcome; overrides let a test misbehave on purpose.
 */
export function syntheticResult(
  a: PhysicalServicesAssignment,
  overrides: {
    resolutionStatus?: PhysicalServicesResult['packet']['resolutionStatus'];
    value?: string;
    conflicts?: ConflictRecord[];
    openQuestions?: OpenQuestion[];
    inputLimitations?: string[];
  } = {},
): PhysicalServicesResult {
  const fieldId = a.task.catalogRowId!;
  const question = (text: string, blocker: string, requestedDocuments: string[] = []) => ({
    questionId: `q-${fieldId}`,
    subjectId: fieldId,
    question: text,
    blocker,
    requestedDocuments,
    raisedAt: a.producedAt,
  });
  let status: PhysicalServicesResult['packet']['resolutionStatus'];
  let value: string | undefined;
  let conflicts: ConflictRecord[] = [];
  let openQuestions: OpenQuestion[] = [];
  let inputLimitations: string[] = [];
  switch (a.lookup.outcome) {
    case 'supported': {
      const kind = getField(fieldId)!.valueKind;
      const distinct = distinctServicesValues(
        kind,
        a.evidence.map((item) => item.fact.value),
      );
      if (distinct.length > 1) {
        status = 'conflicting';
        conflicts = [
          {
            conflictId: `conflict-${fieldId}`,
            subjectId: fieldId,
            evidenceIds: a.evidence.map((item) => item.evidenceId),
            description: `${a.evidence.length} PB-027 sources disagree: ${distinct.join(' vs ')}`,
            recordedAt: a.producedAt,
          },
        ];
      } else {
        status = 'evidenced';
        value = a.evidence[0]!.fact.value;
      }
      break;
    }
    case 'not-found':
      status = 'not-found';
      inputLimitations = ['The cited search returned no record; this is not a finding of absence.'];
      break;
    case 'unavailable':
      status = 'unavailable';
      openQuestions = [question('What would make the holding source readable?', a.lookup.reason)];
      inputLimitations = [`Holding source could not be read: ${a.lookup.reason}`];
      break;
    case 'requires-document':
      status = 'requires-document';
      openQuestions = [
        question(
          `Which customer document answers ${fieldId}?`,
          a.lookup.reason,
          a.lookup.requestedDocuments,
        ),
      ];
      break;
  }
  const chosenValue = overrides.value ?? value;
  return {
    assignmentSha256: physicalServicesAssignmentHash(a),
    packet: parseResearchPacket({
      packetVersion: 1,
      packetId: a.packetId,
      task: a.task,
      catalogRowId: fieldId,
      ...(chosenValue !== undefined ? { value: chosenValue } : {}),
      resolutionStatus: overrides.resolutionStatus ?? status,
      proposedFacts: a.evidence.map((item) => item.fact),
      sources: physicalServicesSources(a),
      supportingPassages: a.evidence.map(({ fact }) => ({
        factId: fact.factId,
        sourceId: fact.sourceId,
        passage: fact.supportingPassage,
        ...(fact.supportingLocator !== undefined ? { locator: fact.supportingLocator } : {}),
      })),
      authoritiesSearched: a.lookup.searched,
      conflicts: overrides.conflicts ?? conflicts,
      openQuestions: overrides.openQuestions ?? openQuestions,
      limitations: {
        toolLimitations: a.lookupLimitations,
        inputLimitations: overrides.inputLimitations ?? inputLimitations,
      },
      usage: { toolCalls: 0, elapsedMs: 0 },
      producedAt: a.producedAt,
    }),
  };
}
