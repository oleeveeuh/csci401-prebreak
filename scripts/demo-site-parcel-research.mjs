/**
 * PB-031 site and parcel research synthetic workflow demonstration.
 * Execute only inside a sandbox.
 *
 * Runs the completed dependency chain over a synthetic stakeholder task —
 * PB-024 subject location, PB-025 parcel assessor lookup, PB-026 site GIS —
 * and then one bounded site-parcel-researcher delegation on the
 * credential-free scripted runtime:
 *
 *   1. an honest specialist: subject + assessor + jurisdiction facts quoted
 *      from the verified artifacts, parcel.boundary and the flood zone cited
 *      from parcel-matched PB-026 layers, parcel.net_acres reported as a
 *      customer-document wall — then the caller appends the PB-021 proposals;
 *   2. a specialist that claims a PB-026 GIS value when PB-026 has not run
 *      for the task: rejected whole, nothing published or stored.
 *
 * Everything here is fictional fixture data; nothing is a real-world record.
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import console from 'node:console';
import { buildDocumentManifestFromDocuments } from '../dist/orchestration/document-manifest.js';
import { initializeStakeholderWorkspace } from '../dist/orchestration/stakeholder-workspace.js';
import {
  normalizeSubjectLocation,
  readSubjectLocation,
} from '../dist/orchestration/subject-location.js';
import { lookupParcelAssessor } from '../dist/orchestration/parcel-assessor.js';
import { lookupSiteGis } from '../dist/orchestration/site-gis.js';
import { runSiteParcelResearch } from '../dist/orchestration/site-parcel-research.js';
import { appendEvidence, evidenceRecordId, readEvidenceStore } from '../dist/evidence/store.js';
import {
  siteParcelLocationSourceId,
  siteParcelResearchPacketId,
  siteParcelResearchTaskId,
} from '../dist/schemas/site-parcel-research.js';
import { fixtureJurisdictionResolver } from './fixture-jurisdictions.mjs';
import { fixtureAssessorResolver } from './fixture-assessor.mjs';
import { fixtureGisResolver } from './fixture-gis.mjs';

mkdirSync(resolve('tmp'), { recursive: true });

const RETRIEVED_ON = '2026-10-27';
const AT = new Date(RETRIEVED_ON).toISOString();
const TASK_ID = 'demo-sp-honest';
const FIELDS = [
  'parcel.apn',
  'parcel.assessor_id',
  'parcel.gross_acres',
  'parcel.county',
  'parcel.boundary',
  'parcel.net_acres',
  'physical.flood_zone',
  'jurisdiction.planning_agency',
];
const JURISDICTIONS = ['City of Example', 'Example County', 'CA'];

/** The fixture GIS sources the scripted reply cites, by index. */
const GIS_SPECS = [
  {
    citation: 'Synthetic Example County parcel layer (fictional), fixture layer "parcels"',
    publisher: 'Example County GIS',
    service: 'parcels/FeatureServer/0',
  },
  null,
  {
    citation: 'Synthetic Flood hazard layer (fictional), fixture layer "flood"',
    publisher: 'Synthetic flood mapping program',
    service: 'flood-hazard/MapServer/28',
  },
];

const bundleDir = mkdtempSync(join(resolve('tmp'), 'sp-bundle-'));
const wsDir = mkdtempSync(join(resolve('tmp'), 'sp-ws-'));

try {
  // ─── Workspace + completed dependency chain (synthetic fixtures) ────────────
  const request = {
    version: 1,
    taskId: TASK_ID,
    objective: 'PB-031 demonstration: parcel identity, jurisdiction, ownership, and GIS facts',
    subject: {
      apn: '0123-456-789',
      address: '100 North Main Street, Example, CA 90000',
      jurisdiction: 'City of Example',
      county: 'Example County',
      state: 'CA',
    },
    projectContext: {},
    requestedFieldIds: FIELDS,
    existingFindings: [],
    documents: [],
  };
  const built = buildDocumentManifestFromDocuments({ taskId: TASK_ID, documents: [] }, bundleDir);
  if (!built.ok) throw new Error(`manifest build failed: ${JSON.stringify(built)}`);
  const initialized = initializeStakeholderWorkspace(request, built.manifest, wsDir);
  if (!initialized.ok) throw new Error(`workspace init failed: ${JSON.stringify(initialized)}`);
  const ws = initialized.workspacePath;

  const location = await normalizeSubjectLocation(ws, TASK_ID, {
    resolver: fixtureJurisdictionResolver(),
    retrievedOn: RETRIEVED_ON,
  });
  const parcel = await lookupParcelAssessor(ws, TASK_ID, {
    resolver: fixtureAssessorResolver('found'),
    locationPath: location.relativePath,
    retrievedOn: RETRIEVED_ON,
  });
  const gis = await lookupSiteGis(ws, TASK_ID, {
    resolver: fixtureGisResolver({ mode: 'found' }),
    locationPath: location.relativePath,
    retrievedOn: RETRIEVED_ON,
  });
  console.log('PB-024 subject-location artifact:', location.relativePath);
  console.log('PB-025 parcel-assessor outcome  :', parcel.result.kind);
  console.log('PB-026 site-gis outcome         :', gis.result.kind);

  // ─── Canonical echo material, derived the same way the runner derives it ────
  const requestSourceId = evidenceRecordId('source', TASK_ID, {
    kind: 'stakeholder-request',
    retrievedOn: RETRIEVED_ON,
  });
  const assessorSourceId = evidenceRecordId('source', TASK_ID, {
    resolverName: 'fixture-assessor',
    sourceIndex: 0,
    citation: 'Synthetic Example County Assessor record (fictional)',
    retrievedOn: RETRIEVED_ON,
  });
  const locationHash = /location-([a-f0-9]{64})\.json$/.exec(location.relativePath)[1];
  const locationSourceId = siteParcelLocationSourceId(TASK_ID, locationHash);
  const parcelBase = parcel.relativePath.replace(/\.json$/, '');
  const gisBase = gis.relativePath.replace(/\.json$/, '');
  const gisSourceId = (index) =>
    evidenceRecordId('source', TASK_ID, {
      resolver: 'fixture-gis',
      index,
      citation: GIS_SPECS[index].citation,
      service: GIS_SPECS[index].service,
      retrievedOn: RETRIEVED_ON,
    });
  const locationResult = readSubjectLocation(ws, TASK_ID, location.relativePath).result;
  const aspectPassage = (aspect) => {
    const found = locationResult.aspects.find((entry) => entry.aspect === aspect);
    return (
      `Resolved ${aspect} for task ${TASK_ID}: "${found.value}"` +
      (found.caveats.length > 0 ? ` — ${found.caveats.join(' ')}` : '')
    );
  };

  const quotedFact = (factId, sourceId, locator, passage, value) => ({
    factId,
    value,
    supportingPassage: passage,
    supportingLocator: locator,
    sourceId,
    claimType: 'document-extract',
    derivation: 'source-extracted-value',
  });
  const mirror = (facts) =>
    facts.map((f) => ({
      factId: f.factId,
      sourceId: f.sourceId,
      passage: f.supportingPassage,
      locator: f.supportingLocator,
    }));
  const packet = (fieldId, over = {}) => ({
    packetVersion: 1,
    packetId: siteParcelResearchPacketId(TASK_ID, fieldId),
    task: {
      taskId: siteParcelResearchTaskId(TASK_ID, fieldId),
      catalogRowId: fieldId,
      question: `Research the field ${fieldId} for task ${TASK_ID} from the available jurisdiction, parcel-assessor, and subject proposals.`,
      jurisdictions: JURISDICTIONS,
      assignedRole: 'site-parcel-researcher',
      createdAt: AT,
    },
    catalogRowId: fieldId,
    resolutionStatus: 'unavailable',
    proposedFacts: [],
    sources: [],
    supportingPassages: [],
    conflicts: [],
    authoritiesSearched: [],
    openQuestions: [],
    limitations: { toolLimitations: [], inputLimitations: ['Nothing available for this field.'] },
    usage: { toolCalls: 0, elapsedMs: 0 },
    producedAt: AT,
    ...over,
  });

  /** The scripted runtime: echoes the assignment hash the task letter states. */
  const scriptedRuntime = (packetsFor) => {
    let n = 0;
    return {
      info: { packageName: 'demo', packageVersion: '0', profile: 'scripted-demo' },
      delegations: [],
      workspaceRoot: ws,
      get tools() {
        return [];
      },
      get denials() {
        return [];
      },
      async start() {},
      async close() {},
      configurePermissions() {},
      registerTool() {},
      async run() {
        throw new Error('the Lead does not call run()');
      },
      async callTool() {
        throw new Error('the Lead does not call callTool()');
      },
      async launchSubagent(launch) {
        this.delegations.push(launch);
        const sha = /assignmentSha256: ([a-f0-9]{64})/.exec(launch.task)[1];
        const sessionId = `scripted-demo-${++n}`;
        return {
          finalText: JSON.stringify({
            formatVersion: 'site-parcel-research-1',
            taskId: TASK_ID,
            assignmentSha256: sha,
            packets: packetsFor(launch),
          }),
          structured: undefined,
          sessionId,
          childSessionIds: [],
          usage: { toolCalls: 2, elapsedMs: 1500 },
        };
      },
    };
  };

  // ─── Scenario 1: an honest specialist ────────────────────────────────────────
  const apnFact = quotedFact(
    'fact-apn',
    requestSourceId,
    'subject.apn',
    'Supplied subject APN: 0123-456-789',
    '0123-456-789',
  );
  const acresFact = quotedFact(
    'fact-acres',
    assessorSourceId,
    `${parcelBase}#fields.parcel.gross_acres[0]`,
    'Lot size: 0.25 acres',
    '0.25',
  );
  const assessorIdFact = quotedFact(
    'fact-assessor-id',
    assessorSourceId,
    `${parcelBase}#fields.parcel.assessor_id[0]`,
    'Parcel ID: APN-0123-456-789',
    'APN-0123-456-789',
  );
  const permittingFact = quotedFact(
    'fact-permitting',
    locationSourceId,
    `${location.relativePath}#aspects.permittingJurisdiction`,
    aspectPassage('permittingJurisdiction'),
    'Example',
  );
  const countyFact = quotedFact(
    'fact-county',
    locationSourceId,
    `${location.relativePath}#aspects.county`,
    aspectPassage('county'),
    'Example County',
  );
  const BOUNDARY_VALUE = 'Polygon reference fixture://gis/parcels/0123456789 (4 vertices)';
  const boundaryPassage = `parcel.boundary value "${BOUNDARY_VALUE}" from the parcel-geometry layer (Example County GIS)`;
  const boundaryFact = quotedFact(
    'fact-boundary',
    gisSourceId(0),
    `${gisBase}#layers.parcel-geometry.values.parcel.boundary`,
    boundaryPassage,
    BOUNDARY_VALUE,
  );
  const FLOOD_VALUE = 'Zone X (area of minimal flood hazard)';
  const floodPassage = `physical.flood_zone value "${FLOOD_VALUE}" from the flood-hazard layer (Synthetic flood mapping program)`;
  const floodFact = quotedFact(
    'fact-flood',
    gisSourceId(2),
    `${gisBase}#layers.flood-hazard.values.physical.flood_zone`,
    floodPassage,
    FLOOD_VALUE,
  );
  const requestSource = {
    sourceId: requestSourceId,
    citation: 'inputs/research-request.json (validated subject; customer-supplied values)',
    publisher: 'Stakeholder request',
    authority: 'primary-document',
    retrievedOn: RETRIEVED_ON,
  };
  const assessorSource = {
    sourceId: assessorSourceId,
    citation: 'Synthetic Example County Assessor record (fictional)',
    publisher: 'Example County Assessor',
    authority: 'agency-database',
    retrievedOn: RETRIEVED_ON,
    url: 'https://assessor.example.gov/parcel/0123-456-789',
  };
  const locationSource = {
    sourceId: locationSourceId,
    citation: location.relativePath,
    publisher: 'Prebreak subject-location stage',
    authority: 'secondary-source',
    retrievedOn: RETRIEVED_ON,
  };
  const gisSource = (index) => ({
    sourceId: gisSourceId(index),
    citation: GIS_SPECS[index].citation,
    publisher: GIS_SPECS[index].publisher,
    authority: 'agency-database',
    retrievedOn: RETRIEVED_ON,
    asOf: '2026-01-01',
  });

  const honest = scriptedRuntime(() => [
    packet('parcel.apn', {
      resolutionStatus: 'evidenced',
      value: '0123-456-789',
      sources: [requestSource],
      proposedFacts: [apnFact],
      supportingPassages: mirror([apnFact]),
      limitations: { toolLimitations: [], inputLimitations: [] },
    }),
    packet('parcel.gross_acres', {
      resolutionStatus: 'evidenced',
      value: '0.25',
      sources: [assessorSource],
      proposedFacts: [acresFact],
      supportingPassages: mirror([acresFact]),
      limitations: { toolLimitations: [], inputLimitations: [] },
    }),
    packet('parcel.assessor_id', {
      resolutionStatus: 'evidenced',
      value: 'APN-0123-456-789',
      sources: [assessorSource],
      proposedFacts: [assessorIdFact],
      supportingPassages: mirror([assessorIdFact]),
      limitations: { toolLimitations: [], inputLimitations: [] },
    }),
    packet('parcel.county', {
      resolutionStatus: 'evidenced',
      value: 'Example County',
      sources: [locationSource],
      proposedFacts: [countyFact],
      supportingPassages: mirror([countyFact]),
      limitations: { toolLimitations: [], inputLimitations: [] },
    }),
    packet('jurisdiction.planning_agency', {
      resolutionStatus: 'evidenced',
      value: 'Example',
      sources: [locationSource],
      proposedFacts: [permittingFact],
      supportingPassages: mirror([permittingFact]),
      limitations: { toolLimitations: [], inputLimitations: [] },
    }),
    packet('parcel.boundary', {
      resolutionStatus: 'evidenced',
      value: BOUNDARY_VALUE,
      sources: [gisSource(0)],
      proposedFacts: [boundaryFact],
      supportingPassages: mirror([boundaryFact]),
      limitations: { toolLimitations: [], inputLimitations: [] },
    }),
    packet('physical.flood_zone', {
      resolutionStatus: 'evidenced',
      value: FLOOD_VALUE,
      sources: [gisSource(2)],
      proposedFacts: [floodFact],
      supportingPassages: mirror([floodFact]),
      limitations: { toolLimitations: [], inputLimitations: [] },
    }),
    packet('parcel.net_acres', {
      resolutionStatus: 'requires-document',
      openQuestions: [
        {
          questionId: 'q-net-acres',
          subjectId: 'parcel.net_acres',
          question: 'Provide the survey or title report showing net acreage.',
          blocker:
            'Net acreage requires a customer document; the assessor record does not carry it.',
          requestedDocuments: [],
          raisedAt: AT,
        },
      ],
    }),
  ]);
  await honest.start();
  const run = await runSiteParcelResearch(ws, honest, {
    taskId: TASK_ID,
    fieldIds: FIELDS,
    locationPath: location.relativePath,
    parcelPath: parcel.relativePath,
    gisPath: gis.relativePath,
    retrievedOn: RETRIEVED_ON,
  });
  if (run.status !== 'completed') {
    throw new Error(`honest scenario did not complete: ${JSON.stringify(run)}`);
  }
  const stored = appendEvidence(ws, run.proposals);
  const store = readEvidenceStore(ws, TASK_ID);
  console.log('honest run status   :', run.status, run.repeated ? '(repeated)' : '');
  console.log('result artifact     :', run.resultRelativePath);
  console.log('stored transaction  :', stored.relativePath, stored.repeated ? '(repeat)' : '(new)');
  console.log(
    'evidence store      :',
    `${store.evidence.length} evidence item(s), ${store.packets.length} packet(s), ${store.conflicts.length} conflict(s)`,
  );
  const boundary = run.result.packets.find((p) => p.catalogRowId === 'parcel.boundary');
  console.log(
    'parcel.boundary     :',
    boundary.resolutionStatus + ' — cited from a parcel-matched PB-026 layer:',
    boundary.value,
  );

  // ─── Scenario 2: a GIS claim when PB-026 has not run ────────────────────────
  const claiming = scriptedRuntime(() => [
    packet('parcel.boundary', {
      resolutionStatus: 'derived',
      value: 'roughly a rectangle',
      limitations: { toolLimitations: [], inputLimitations: [] },
    }),
  ]);
  await claiming.start();
  const refused = await runSiteParcelResearch(ws, claiming, {
    taskId: TASK_ID,
    fieldIds: FIELDS,
    locationPath: location.relativePath,
    parcelPath: parcel.relativePath,
    retrievedOn: RETRIEVED_ON,
  });
  if (refused.status !== 'rejected') {
    throw new Error(`GIS-claim scenario was not rejected: ${JSON.stringify(refused)}`);
  }
  console.log('gis-claim run status:', refused.status, '—', refused.reason);
  console.log(
    'nothing published   :',
    readdirSync(join(ws, 'research', 'site-parcel-research')).length === 1
      ? 'only the honest run’s artifact'
      : 'UNEXPECTED',
  );

  console.log(
    'PASS: PB-024 -> PB-025 -> PB-026 -> one bounded read-only site-parcel-researcher -> ' +
      'validated result (verbatim quotes, canonical sources, parcel-matched GIS values only) -> ' +
      'explicit PB-021 append. The PB-026 boundary held: the boundary came from a matched layer, ' +
      'and a GIS claim without a PB-026 artifact was rejected whole. Everything stored is an ' +
      'UNVERIFIED PROPOSAL: no coverage advanced, nothing was exported.',
  );
} finally {
  rmSync(bundleDir, { recursive: true, force: true });
  rmSync(wsDir, { recursive: true, force: true });
}
