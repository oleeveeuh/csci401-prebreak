/**
 * PB-031 orchestration tests: the bounded delegation over the completed
 * dependencies (PB-024 subject location + PB-025 parcel assessor + PB-026
 * site GIS), the provenance validation against the canonical sources, the
 * PB-026 boundary (parcel-matched GIS values only; explicitly unavailable
 * pending PB-026), budget gating, and the deterministic PB-021 handoff.
 * Credential-free: the specialist is a scripted runtime whose reply each test
 * chooses, and the upstream stages run against the repository's synthetic
 * fixture resolvers.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { buildDocumentManifestFromDocuments } from '../../src/orchestration/document-manifest.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import {
  normalizeSubjectLocation,
  readSubjectLocation,
} from '../../src/orchestration/subject-location.js';
import { lookupParcelAssessor } from '../../src/orchestration/parcel-assessor.js';
import { lookupSiteGis } from '../../src/orchestration/site-gis.js';
import {
  buildSiteParcelResearchSupport,
  SITE_PARCEL_RESEARCH_TOOLS,
  SiteParcelConfigError,
  runSiteParcelResearch,
} from '../../src/orchestration/site-parcel-research.js';
import { appendEvidence, evidenceRecordId, readEvidenceStore } from '../../src/evidence/store.js';
import {
  siteParcelLocationSourceId,
  siteParcelResearchPacketId,
  siteParcelResearchTaskId,
} from '../../src/schemas/site-parcel-research.js';
import type { ProposedFact, SourceRecord } from '../../src/schemas/evidence.js';
import type { ResearchPacket, ResearchTask } from '../../src/schemas/research-packet.js';
import type { SubagentRequest } from '../../src/harness/types.js';
import { ScriptedRuntime, tempRoots } from '../helpers/lead-fixtures.js';
// @ts-expect-error plain ESM
import { fixtureJurisdictionResolver } from '../../scripts/fixture-jurisdictions.mjs';
// @ts-expect-error plain ESM
import { fixtureAssessorResolver } from '../../scripts/fixture-assessor.mjs';
// @ts-expect-error plain ESM
import { fixtureGisResolver } from '../../scripts/fixture-gis.mjs';

const roots = tempRoots('pb031-orch-');
const newRoot = roots.newRoot;
afterEach(roots.cleanupRoots);

const RETRIEVED_ON = '2026-10-25' as const;
const AT = '2026-10-25T00:00:00.000Z';
const JURISDICTIONS = ['City of Example', 'Example County', 'CA'];
const FIELDS = [
  'parcel.apn',
  'parcel.assessor_id',
  'parcel.gross_acres',
  'parcel.county',
  'parcel.boundary',
  'parcel.net_acres',
  'physical.flood_zone',
];

interface Chain {
  workspacePath: string;
  taskId: string;
  locationPath: string;
  parcelPath?: string | undefined;
  gisPath?: string | undefined;
}

/** A real PB-010 workspace with the established PB-024 -> PB-025 -> PB-026 chain run over it. */
async function buildChain(
  taskId: string,
  opts: {
    assessorMode?: string;
    runParcel?: boolean;
    gisMode?: string;
    runGis?: boolean;
  } = {},
): Promise<Chain> {
  const bundle = newRoot();
  const ws = newRoot();
  const request = {
    version: 1,
    taskId,
    objective: 'PB-031 orchestration test task',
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
  const built = buildDocumentManifestFromDocuments({ taskId, documents: [] }, bundle);
  if (!built.ok) throw new Error(`manifest build failed: ${JSON.stringify(built)}`);
  const initialized = initializeStakeholderWorkspace(request, built.manifest, ws);
  if (!initialized.ok) throw new Error(`workspace init failed: ${JSON.stringify(initialized)}`);
  const workspacePath = initialized.workspacePath;

  const location = await normalizeSubjectLocation(workspacePath, taskId, {
    resolver: fixtureJurisdictionResolver(),
    retrievedOn: RETRIEVED_ON,
  });
  let parcelPath: string | undefined;
  if (opts.runParcel !== false) {
    const parcel = await lookupParcelAssessor(workspacePath, taskId, {
      resolver: fixtureAssessorResolver(opts.assessorMode ?? 'found'),
      locationPath: location.relativePath,
      retrievedOn: RETRIEVED_ON,
    });
    parcelPath = parcel.relativePath;
  }
  let gisPath: string | undefined;
  if (opts.runGis !== false) {
    const gis = await lookupSiteGis(workspacePath, taskId, {
      resolver: fixtureGisResolver({ mode: opts.gisMode ?? 'found' }),
      locationPath: location.relativePath,
      retrievedOn: RETRIEVED_ON,
    });
    gisPath = gis.relativePath;
  }
  return { workspacePath, taskId, locationPath: location.relativePath, parcelPath, gisPath };
}

// ─── Canonical echo material, derived the same way the runner derives it ────

const requestSource = (taskId: string): SourceRecord => ({
  sourceId: evidenceRecordId('source', taskId, {
    kind: 'stakeholder-request',
    retrievedOn: RETRIEVED_ON,
  }),
  citation: 'inputs/research-request.json (validated subject; customer-supplied values)',
  publisher: 'Stakeholder request',
  authority: 'primary-document',
  retrievedOn: RETRIEVED_ON,
});

const assessorSource = (taskId: string): SourceRecord => ({
  sourceId: evidenceRecordId('source', taskId, {
    resolverName: 'fixture-assessor',
    sourceIndex: 0,
    citation: 'Synthetic Example County Assessor record (fictional)',
    retrievedOn: RETRIEVED_ON,
  }),
  citation: 'Synthetic Example County Assessor record (fictional)',
  publisher: 'Example County Assessor',
  authority: 'agency-database',
  retrievedOn: RETRIEVED_ON,
  url: 'https://assessor.example.gov/parcel/0123-456-789',
});

const locationSource = (taskId: string, locationPath: string): SourceRecord => ({
  sourceId: (() => {
    const hash = /location-([a-f0-9]{64})\.json$/.exec(locationPath)![1]!;
    return siteParcelLocationSourceId(taskId, hash);
  })(),
  citation: locationPath,
  publisher: 'Prebreak subject-location stage',
  authority: 'secondary-source',
  retrievedOn: RETRIEVED_ON,
});

const gisSource = (taskId: string, sourceIndex: number): SourceRecord => {
  const specs = [
    {
      citation: 'Synthetic Example County parcel layer (fictional), fixture layer "parcels"',
      publisher: 'Example County GIS',
      service: 'parcels/FeatureServer/0',
    },
    {
      citation: 'Synthetic Elevation and slope model (fictional), fixture layer "elevation"',
      publisher: 'Synthetic elevation program',
      service: 'elevation/ImageServer',
    },
    {
      citation: 'Synthetic Flood hazard layer (fictional), fixture layer "flood"',
      publisher: 'Synthetic flood mapping program',
      service: 'flood-hazard/MapServer/28',
    },
  ];
  const spec = specs[sourceIndex]!;
  return {
    sourceId: evidenceRecordId('source', taskId, {
      resolver: 'fixture-gis',
      index: sourceIndex,
      citation: spec.citation,
      service: spec.service,
      retrievedOn: RETRIEVED_ON,
    }),
    citation: spec.citation,
    publisher: spec.publisher,
    authority: 'agency-database',
    retrievedOn: RETRIEVED_ON,
    asOf: '2026-01-01',
  };
};

const gisLocator = (gisPath: string, locator: string): string =>
  `${gisPath.replace(/\.json$/, '')}#${locator}`;

const taskFor = (taskId: string, fieldId: string): ResearchTask => ({
  taskId: siteParcelResearchTaskId(taskId, fieldId),
  catalogRowId: fieldId,
  question: `Research the field ${fieldId} for task ${taskId} from the available jurisdiction, parcel-assessor, and subject proposals.`,
  jurisdictions: JURISDICTIONS,
  assignedRole: 'site-parcel-researcher',
  createdAt: AT,
});

function packetFor(
  taskId: string,
  fieldId: string,
  over: Partial<ResearchPacket> = {},
): ResearchPacket {
  return {
    packetVersion: 1,
    packetId: siteParcelResearchPacketId(taskId, fieldId),
    task: taskFor(taskId, fieldId),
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
  };
}

function quotedFact(over: {
  factId: string;
  sourceId: string;
  locator: string;
  passage: string;
  value: string;
}): ProposedFact {
  return {
    factId: over.factId,
    value: over.value,
    supportingPassage: over.passage,
    supportingLocator: over.locator,
    sourceId: over.sourceId,
    claimType: 'document-extract',
    derivation: 'source-extracted-value',
  };
}

const mirror = (facts: ProposedFact[]) =>
  facts.map((f) => ({
    factId: f.factId,
    sourceId: f.sourceId,
    passage: f.supportingPassage,
    locator: f.supportingLocator,
  }));

/**
 * The honest full reply for the fixture chain: subject APN from the saved
 * request, assessor facts from the verified PB-025 artifact, parcel-matched
 * GIS values from the verified PB-026 artifact, and explicit walls for the
 * customer-document boundary.
 */
function honestPackets(chain: Chain): ResearchPacket[] {
  const taskId = chain.taskId;
  const parcelBase = chain.parcelPath!.replace(/\.json$/, '');
  const apnFact = quotedFact({
    factId: 'fact-apn',
    sourceId: requestSource(taskId).sourceId,
    locator: 'subject.apn',
    passage: 'Supplied subject APN: 0123-456-789',
    value: '0123-456-789',
  });
  const acresFact = quotedFact({
    factId: 'fact-acres',
    sourceId: assessorSource(taskId).sourceId,
    locator: `${parcelBase}#fields.parcel.gross_acres[0]`,
    passage: 'Lot size: 0.25 acres',
    value: '0.25',
  });
  const assessorIdFact = quotedFact({
    factId: 'fact-assessor-id',
    sourceId: assessorSource(taskId).sourceId,
    locator: `${parcelBase}#fields.parcel.assessor_id[0]`,
    passage: 'Parcel ID: APN-0123-456-789',
    value: 'APN-0123-456-789',
  });
  const BOUNDARY_VALUE = 'Polygon reference fixture://gis/parcels/0123456789 (4 vertices)';
  const boundaryFact = quotedFact({
    factId: 'fact-boundary',
    sourceId: gisSource(taskId, 0).sourceId,
    locator: gisLocator(chain.gisPath!, 'layers.parcel-geometry.values.parcel.boundary'),
    passage: `parcel.boundary value "${BOUNDARY_VALUE}" from the parcel-geometry layer (Example County GIS)`,
    value: BOUNDARY_VALUE,
  });
  const FLOOD_VALUE = 'Zone X (area of minimal flood hazard)';
  const floodFact = quotedFact({
    factId: 'fact-flood',
    sourceId: gisSource(taskId, 2).sourceId,
    locator: gisLocator(chain.gisPath!, 'layers.flood-hazard.values.physical.flood_zone'),
    passage: `physical.flood_zone value "${FLOOD_VALUE}" from the flood-hazard layer (Synthetic flood mapping program)`,
    value: FLOOD_VALUE,
  });
  return [
    packetFor(taskId, 'parcel.apn', {
      resolutionStatus: 'evidenced',
      value: '0123-456-789',
      sources: [requestSource(taskId)],
      proposedFacts: [apnFact],
      supportingPassages: mirror([apnFact]),
      limitations: { toolLimitations: [], inputLimitations: [] },
    }),
    packetFor(taskId, 'parcel.gross_acres', {
      resolutionStatus: 'evidenced',
      value: '0.25',
      sources: [assessorSource(taskId)],
      proposedFacts: [acresFact],
      supportingPassages: mirror([acresFact]),
      limitations: { toolLimitations: [], inputLimitations: [] },
    }),
    packetFor(taskId, 'parcel.assessor_id', {
      resolutionStatus: 'evidenced',
      value: 'APN-0123-456-789',
      sources: [assessorSource(taskId)],
      proposedFacts: [assessorIdFact],
      supportingPassages: mirror([assessorIdFact]),
      limitations: { toolLimitations: [], inputLimitations: [] },
    }),
    packetFor(taskId, 'parcel.boundary', {
      resolutionStatus: 'evidenced',
      value: BOUNDARY_VALUE,
      sources: [gisSource(taskId, 0)],
      proposedFacts: [boundaryFact],
      supportingPassages: mirror([boundaryFact]),
      limitations: { toolLimitations: [], inputLimitations: [] },
    }),
    packetFor(taskId, 'physical.flood_zone', {
      resolutionStatus: 'evidenced',
      value: FLOOD_VALUE,
      sources: [gisSource(taskId, 2)],
      proposedFacts: [floodFact],
      supportingPassages: mirror([floodFact]),
      limitations: { toolLimitations: [], inputLimitations: [] },
    }),
    packetFor(taskId, 'parcel.net_acres', {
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
  ];
}

/** A scripted runtime whose reply echoes the assignment hash the task letter states. */
function scripted(
  chain: Chain,
  reply: (request: SubagentRequest) => { packets: ResearchPacket[] },
) {
  return new ScriptedRuntime(chain.workspacePath, (request) => {
    const sha = /assignmentSha256: ([a-f0-9]{64})/.exec(request.task)![1]!;
    return {
      // ScriptedRuntime stringifies "packet" verbatim; here it carries the
      // whole result object.
      packet: {
        formatVersion: 'site-parcel-research-1',
        taskId: chain.taskId,
        assignmentSha256: sha,
        ...reply(request),
      } as unknown as ResearchPacket,
      toolCalls: 3,
      elapsedMs: 4500,
    };
  });
}

const COUNTY_PASSAGE = (chain: Chain): string => {
  const location = readSubjectLocation(chain.workspacePath, chain.taskId, chain.locationPath);
  const county = location.result.aspects.find((aspect) => aspect.aspect === 'county')!;
  return (
    `Resolved county for task ${chain.taskId}: "${county.value}"` +
    (county.caveats.length > 0 ? ` — ${county.caveats.join(' ')}` : '')
  );
};

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('runSiteParcelResearch — completed', () => {
  it('runs the bounded delegation over PB-024 + PB-025 + PB-026 and hands validated proposals to the caller', async () => {
    const chain = await buildChain('pb031-happy');
    const runtime = scripted(chain, () => ({ packets: honestPackets(chain) }));
    await runtime.start();

    const run = await runSiteParcelResearch(chain.workspacePath, runtime, {
      taskId: chain.taskId,
      fieldIds: FIELDS,
      locationPath: chain.locationPath,
      parcelPath: chain.parcelPath,
      gisPath: chain.gisPath,
      retrievedOn: RETRIEVED_ON,
    });

    expect(run.status).toBe('completed');
    if (run.status !== 'completed') return;
    expect(run.assignment.taskId).toBe(chain.taskId);
    expect(run.assignment.role).toBe('site-parcel-researcher');
    expect(run.assignment.tools).toEqual(['read']);
    expect(run.assignment.jurisdictionProposals?.artifactPath).toBe(chain.locationPath);
    expect(run.assignment.parcelProposals?.outcome).toBe('found');
    expect(run.assignment.gisProposals?.outcome).toBe('found');
    expect(run.result.packets).toHaveLength(6);
    // The boundary now carries a PB-026 parcel-matched layer value, cited
    // from the PB-026 source the verified artifact derives.
    const boundary = run.result.packets.find(
      (packet) => packet.catalogRowId === 'parcel.boundary',
    )!;
    expect(boundary.resolutionStatus).toBe('evidenced');
    expect(boundary.proposedFacts[0]!.sourceId).toBe(gisSource(chain.taskId, 0).sourceId);
    expect(boundary.value).toBe('Polygon reference fixture://gis/parcels/0123456789 (4 vertices)');
    // Usage is measured on the run, never inside a packet.
    expect(run.usage).toMatchObject({ toolCalls: 3, elapsedMs: 4500 });
    for (const packet of run.result.packets) {
      expect(packet.usage).toEqual({ toolCalls: 0, elapsedMs: 0 });
    }
    expect(run.resultRelativePath).toMatch(
      /^research\/site-parcel-research\/site-parcel-[a-f0-9]{64}\.json$/,
    );

    // The deterministic PB-021 batch stores cleanly.
    const stored = appendEvidence(chain.workspacePath, run.proposals);
    const store = readEvidenceStore(chain.workspacePath, chain.taskId);
    expect(stored.repeated).toBe(false);
    expect(store.packets).toHaveLength(6);
    expect(store.evidence.length).toBe(5); // apn + acres + assessor_id + boundary + flood
    expect(store.conflicts).toHaveLength(0);
    // Sources collapse onto the canonical identities (request + assessor + two GIS sources).
    expect(store.sources.map((source) => source.sourceId).sort()).toEqual(
      [
        requestSource(chain.taskId).sourceId,
        assessorSource(chain.taskId).sourceId,
        gisSource(chain.taskId, 0).sourceId,
        gisSource(chain.taskId, 2).sourceId,
      ].sort(),
    );
  });

  it('assigns evidence confidence from the canonical source kind, never self-reported', async () => {
    const chain = await buildChain('pb031-confidence');
    const runtime = scripted(chain, () => ({ packets: honestPackets(chain) }));
    await runtime.start();
    const run = await runSiteParcelResearch(chain.workspacePath, runtime, {
      taskId: chain.taskId,
      fieldIds: FIELDS,
      locationPath: chain.locationPath,
      parcelPath: chain.parcelPath,
      gisPath: chain.gisPath,
      retrievedOn: RETRIEVED_ON,
    });
    expect(run.status).toBe('completed');
    if (run.status !== 'completed') return;
    const bySubject = new Map(run.proposals.evidence.map((item) => [item.subjectId, item]));
    expect(bySubject.get('parcel.apn')!.confidence).toBe('low');
    expect(bySubject.get('parcel.apn')!.confidenceRationale).toMatch(/Customer-supplied/);
    expect(bySubject.get('parcel.gross_acres')!.confidence).toBe('medium');
    expect(bySubject.get('parcel.gross_acres')!.confidenceRationale).toMatch(/unverified proposal/);
    expect(bySubject.get('parcel.boundary')!.confidenceRationale).toMatch(/parcel-matched layer/);
  });

  it('reproduces identical bytes on identical inputs and collapses identical findings in the store', async () => {
    const chain = await buildChain('pb031-repeat');
    const options = {
      taskId: chain.taskId,
      fieldIds: FIELDS,
      locationPath: chain.locationPath,
      parcelPath: chain.parcelPath,
      gisPath: chain.gisPath,
      retrievedOn: RETRIEVED_ON,
    };

    // Identical store state: the assignment, letter, reply, and artifact are
    // all identical, and the second publish detects the repeat.
    const first = scripted(chain, () => ({ packets: honestPackets(chain) }));
    await first.start();
    const run1 = await runSiteParcelResearch(chain.workspacePath, first, options);
    expect(run1.status).toBe('completed');
    if (run1.status !== 'completed') return;
    expect(run1.repeated).toBe(false);

    const second = scripted(chain, () => ({ packets: honestPackets(chain) }));
    await second.start();
    const run2 = await runSiteParcelResearch(chain.workspacePath, second, options);
    expect(run2.status).toBe('completed');
    if (run2.status !== 'completed') return;
    expect(run2.assignmentSha256).toBe(run1.assignmentSha256);
    expect(run2.repeated).toBe(true);
    expect(run2.resultPath).toBe(run1.resultPath);

    // The findings batch collapses onto one transaction instead of duplicating.
    appendEvidence(chain.workspacePath, run1.proposals);
    const stored = appendEvidence(chain.workspacePath, run2.proposals);
    expect(stored.repeated).toBe(true);
    const store = readEvidenceStore(chain.workspacePath, chain.taskId);
    expect(store.evidence).toHaveLength(5);

    // After the store grew, a new run is a DIFFERENT assignment (it carries
    // the saved records as context), so its result artifact differs — but
    // identical findings still collapse onto the original transaction.
    const third = scripted(chain, () => ({ packets: honestPackets(chain) }));
    await third.start();
    const run3 = await runSiteParcelResearch(chain.workspacePath, third, options);
    expect(run3.status).toBe('completed');
    if (run3.status !== 'completed') return;
    expect(run3.assignmentSha256).not.toBe(run1.assignmentSha256);
    expect(run3.repeated).toBe(false);
    const storedAgain = appendEvidence(chain.workspacePath, run3.proposals);
    expect(storedAgain.repeated).toBe(true);
    expect(readEvidenceStore(chain.workspacePath, chain.taskId).evidence).toHaveLength(5);
  });

  it('records a conflicting packet against existing PB-021 evidence and stores the conflict', async () => {
    const chain = await buildChain('pb031-conflict');
    // Pre-store prior evidence the assessor value disagrees with.
    appendEvidence(
      chain.workspacePath,
      (() => {
        const source: SourceRecord = {
          sourceId: 'source-prior',
          citation: 'Prior synthetic finding (fictional)',
          publisher: 'Prior synthetic record',
          authority: 'secondary-source',
          retrievedOn: '2026-10-24',
        };
        const fact: ProposedFact = {
          factId: 'fact-prior',
          value: '9.99',
          supportingPassage: 'Prior synthetic lot size: 9.99 acres',
          sourceId: source.sourceId,
          claimType: 'document-extract',
          derivation: 'unknown',
        };
        return {
          taskId: chain.taskId,
          sources: [source],
          facts: [fact],
          evidence: [
            {
              evidenceId: 'ev-prior',
              subjectId: 'parcel.gross_acres',
              fact,
              confidence: 'low',
              confidenceRationale: 'Synthetic prior record; unverified.',
              recordedAt: '2026-10-24',
            },
          ],
        };
      })(),
    );

    const acresFact = quotedFact({
      factId: 'fact-acres',
      sourceId: assessorSource(chain.taskId).sourceId,
      locator: `${chain.parcelPath!.replace(/\.json$/, '')}#fields.parcel.gross_acres[0]`,
      passage: 'Lot size: 0.25 acres',
      value: '0.25',
    });
    const runtime = scripted(chain, () => ({
      packets: [
        packetFor(chain.taskId, 'parcel.gross_acres', {
          resolutionStatus: 'conflicting',
          sources: [assessorSource(chain.taskId)],
          proposedFacts: [acresFact],
          supportingPassages: mirror([acresFact]),
          conflicts: [
            {
              conflictId: 'conflict-acres',
              subjectId: 'parcel.gross_acres',
              evidenceIds: [acresFact.factId, 'ev-prior'],
              description: 'Assessor reports 0.25 acres; the prior record reports 9.99.',
              recordedAt: AT,
            },
          ],
          limitations: { toolLimitations: [], inputLimitations: [] },
        }),
      ],
    }));
    await runtime.start();
    const run = await runSiteParcelResearch(chain.workspacePath, runtime, {
      taskId: chain.taskId,
      fieldIds: ['parcel.gross_acres'],
      locationPath: chain.locationPath,
      parcelPath: chain.parcelPath,
      gisPath: chain.gisPath,
      retrievedOn: RETRIEVED_ON,
    });
    expect(run.status).toBe('completed');
    if (run.status !== 'completed') return;
    // The assignment carried the existing record as context.
    expect(run.assignment.existingEvidence.map((record) => record.evidenceId)).toEqual([
      'ev-prior',
    ]);
    appendEvidence(chain.workspacePath, run.proposals);
    const store = readEvidenceStore(chain.workspacePath, chain.taskId);
    expect(store.conflicts).toHaveLength(1);
    expect(store.conflicts[0]!.evidenceIds.sort()).toEqual([acresFact.factId, 'ev-prior'].sort());
  });

  it('quotes a resolved PB-024 jurisdiction aspect from the verified artifact', async () => {
    const chain = await buildChain('pb031-jurisdiction');
    const countyFact = quotedFact({
      factId: 'fact-county',
      sourceId: locationSource(chain.taskId, chain.locationPath).sourceId,
      locator: `${chain.locationPath}#aspects.county`,
      passage: COUNTY_PASSAGE(chain),
      value: 'Example County',
    });
    const runtime = scripted(chain, () => ({
      packets: [
        packetFor(chain.taskId, 'parcel.county', {
          resolutionStatus: 'evidenced',
          value: 'Example County',
          sources: [locationSource(chain.taskId, chain.locationPath)],
          proposedFacts: [countyFact],
          supportingPassages: mirror([countyFact]),
          limitations: { toolLimitations: [], inputLimitations: [] },
        }),
      ],
    }));
    await runtime.start();
    const run = await runSiteParcelResearch(chain.workspacePath, runtime, {
      taskId: chain.taskId,
      fieldIds: ['parcel.county'],
      locationPath: chain.locationPath,
      parcelPath: chain.parcelPath,
      gisPath: chain.gisPath,
      retrievedOn: RETRIEVED_ON,
    });
    expect(run.status).toBe('completed');
    if (run.status !== 'completed') return;
    appendEvidence(chain.workspacePath, run.proposals);
    const store = readEvidenceStore(chain.workspacePath, chain.taskId);
    expect(store.evidence.at(-1)?.subjectId).toBe('parcel.county');
  });

  it('runs without PB-025 when it has not been executed, and says so on the assignment', async () => {
    const chain = await buildChain('pb031-no-parcel', { runParcel: false });
    const runtime = scripted(chain, () => ({
      packets: [
        packetFor(chain.taskId, 'parcel.assessor_id', {
          limitations: {
            toolLimitations: [],
            inputLimitations: ['PB-025 parcel-assessor proposals are not available this run.'],
          },
        }),
      ],
    }));
    await runtime.start();
    const run = await runSiteParcelResearch(chain.workspacePath, runtime, {
      taskId: chain.taskId,
      fieldIds: ['parcel.assessor_id'],
      locationPath: chain.locationPath,
      retrievedOn: RETRIEVED_ON,
    });
    expect(run.status).toBe('completed');
    if (run.status !== 'completed') return;
    expect(run.assignment.parcelProposals).toBeNull();
    expect(run.assignment.jurisdictionProposals).not.toBeNull();
    expect(run.proposals.evidence).toHaveLength(0);
  });
});

describe('runSiteParcelResearch — rejection and failure', () => {
  it('rejects a reply that echoes another assignment hash', async () => {
    const chain = await buildChain('pb031-bad-hash');
    const runtime = new ScriptedRuntime(chain.workspacePath, () => ({
      // ScriptedRuntime stringifies "packet" verbatim; here it carries the
      // whole result object, with a hash no assignment states.
      packet: {
        formatVersion: 'site-parcel-research-1',
        taskId: chain.taskId,
        assignmentSha256: 'e'.repeat(64),
        packets: honestPackets(chain),
      } as unknown as ResearchPacket,
      toolCalls: 1,
      elapsedMs: 10,
    }));
    await runtime.start();
    const run = await runSiteParcelResearch(chain.workspacePath, runtime, {
      taskId: chain.taskId,
      fieldIds: FIELDS,
      locationPath: chain.locationPath,
      parcelPath: chain.parcelPath,
      gisPath: chain.gisPath,
      retrievedOn: RETRIEVED_ON,
    });
    expect(run.status).toBe('rejected');
    if (run.status !== 'rejected') return;
    expect(run.reason).toMatch(/names assignment/);
  });

  it('rejects a packet that claims a PB-026 GIS value when PB-026 has not run', async () => {
    const chain = await buildChain('pb031-gis-claim', { runGis: false });
    const runtime = scripted(chain, () => ({
      packets: [
        packetFor(chain.taskId, 'parcel.boundary', {
          resolutionStatus: 'derived',
          value: 'roughly rectangular',
          limitations: { toolLimitations: [], inputLimitations: [] },
        }),
      ],
    }));
    await runtime.start();
    const run = await runSiteParcelResearch(chain.workspacePath, runtime, {
      taskId: chain.taskId,
      fieldIds: ['parcel.boundary'],
      locationPath: chain.locationPath,
      parcelPath: chain.parcelPath,
      retrievedOn: RETRIEVED_ON,
    });
    expect(run.status).toBe('rejected');
    if (run.status !== 'rejected') return;
    expect(run.issues.join(' ')).toMatch(/belongs to PB-026 GIS, which has not run/);
  });

  it('evidences assessor gross_acres on a PB-025-only run without a pending-PB-026 disclosure', async () => {
    const chain = await buildChain('pb031-dual-scope', { runGis: false });
    const acresFact = quotedFact({
      factId: 'fact-acres',
      sourceId: assessorSource(chain.taskId).sourceId,
      locator: `${chain.parcelPath!.replace(/\.json$/, '')}#fields.parcel.gross_acres[0]`,
      passage: 'Lot size: 0.25 acres',
      value: '0.25',
    });
    const runtime = scripted(chain, () => ({
      packets: [
        packetFor(chain.taskId, 'parcel.gross_acres', {
          resolutionStatus: 'evidenced',
          value: '0.25',
          sources: [assessorSource(chain.taskId)],
          proposedFacts: [acresFact],
          supportingPassages: mirror([acresFact]),
          limitations: { toolLimitations: [], inputLimitations: [] },
        }),
      ],
    }));
    await runtime.start();
    const run = await runSiteParcelResearch(chain.workspacePath, runtime, {
      taskId: chain.taskId,
      fieldIds: ['parcel.gross_acres'],
      locationPath: chain.locationPath,
      parcelPath: chain.parcelPath,
      retrievedOn: RETRIEVED_ON,
    });
    expect(run.status).toBe('completed');
    if (run.status !== 'completed') return;
    expect(run.assignment.gisProposals).toBeNull();
    const packet = run.result.packets[0]!;
    expect(packet.resolutionStatus).toBe('evidenced');
    // The pending-PB-026 disclosure never lands on a dual-scope field the
    // assessor context legitimately answered.
    expect(packet.limitations.inputLimitations.join(' ')).not.toMatch(/PB-026/);
  });

  it('reports an unavailable GIS field with the deterministic pending-PB-026 disclosure', async () => {
    const chain = await buildChain('pb031-gis-pending', { runGis: false });
    const runtime = scripted(chain, () => ({
      packets: [
        packetFor(chain.taskId, 'parcel.boundary', {
          limitations: {
            toolLimitations: [],
            inputLimitations: ['PB-026 GIS has not run for this task.'],
          },
        }),
      ],
    }));
    await runtime.start();
    const run = await runSiteParcelResearch(chain.workspacePath, runtime, {
      taskId: chain.taskId,
      fieldIds: ['parcel.boundary'],
      locationPath: chain.locationPath,
      parcelPath: chain.parcelPath,
      retrievedOn: RETRIEVED_ON,
    });
    expect(run.status).toBe('completed');
    if (run.status !== 'completed') return;
    expect(run.assignment.gisProposals).toBeNull();
    const boundary = run.result.packets[0]!;
    expect(boundary.resolutionStatus).toBe('unavailable');
    expect(boundary.limitations.inputLimitations.join(' ')).toMatch(
      /requires PB-026 GIS results, which are not available for this task/,
    );
  });

  it('appends the deterministic coverage-gap disclosure, never a clear condition', async () => {
    const chain = await buildChain('pb031-gis-gap', { gisMode: 'not-covered' });
    const runtime = scripted(chain, () => ({
      packets: [
        packetFor(chain.taskId, 'physical.flood_zone', {
          limitations: {
            toolLimitations: [],
            inputLimitations: ['The flood layer had no data for this parcel.'],
          },
        }),
      ],
    }));
    await runtime.start();
    const run = await runSiteParcelResearch(chain.workspacePath, runtime, {
      taskId: chain.taskId,
      fieldIds: ['physical.flood_zone'],
      locationPath: chain.locationPath,
      parcelPath: chain.parcelPath,
      gisPath: chain.gisPath,
      retrievedOn: RETRIEVED_ON,
    });
    expect(run.status).toBe('completed');
    if (run.status !== 'completed') return;
    expect(run.assignment.gisProposals?.outcome).toBe('found');
    const flood = run.result.packets[0]!;
    expect(flood.resolutionStatus).toBe('unavailable');
    expect(flood.limitations.inputLimitations.join(' ')).toMatch(
      /flood-hazard layer is not-covered for this parcel/,
    );
    expect(flood.limitations.inputLimitations.join(' ')).toMatch(/never a clear condition/);
  });

  it('rejects a non-JSON reply', async () => {
    const chain = await buildChain('pb031-not-json');
    const runtime = new ScriptedRuntime(chain.workspacePath, () => ({ text: 'no json here' }));
    await runtime.start();
    const run = await runSiteParcelResearch(chain.workspacePath, runtime, {
      taskId: chain.taskId,
      fieldIds: FIELDS,
      locationPath: chain.locationPath,
      parcelPath: chain.parcelPath,
      gisPath: chain.gisPath,
      retrievedOn: RETRIEVED_ON,
    });
    expect(run).toMatchObject({ status: 'rejected', reason: 'reply is not JSON' });
  });

  it('refuses a specialist that spawned agents of its own and counts its usage', async () => {
    const chain = await buildChain('pb031-child-agent');
    const runtime = new ScriptedRuntime(chain.workspacePath, () => ({
      // ScriptedRuntime stringifies "packet" verbatim; here it carries the
      // whole (empty) result object, and the child spawns agents of its own.
      packet: {
        formatVersion: 'site-parcel-research-1',
        taskId: chain.taskId,
        assignmentSha256: '0'.repeat(64),
        packets: [],
      } as unknown as ResearchPacket,
      childSessionIds: ['rogue-child'],
      toolCalls: 2,
      elapsedMs: 200,
    }));
    await runtime.start();
    const run = await runSiteParcelResearch(chain.workspacePath, runtime, {
      taskId: chain.taskId,
      fieldIds: FIELDS,
      locationPath: chain.locationPath,
      parcelPath: chain.parcelPath,
      gisPath: chain.gisPath,
      retrievedOn: RETRIEVED_ON,
    });
    expect(run.status).toBe('delegation-failed');
    if (run.status !== 'delegation-failed') return;
    expect(run.reason).toMatch(/child-agent/);
    expect(run.usage).toMatchObject({ toolCalls: 2 });
    expect(run.budget.consumed.toolCalls).toBe(2);
  });

  it('never launches on an already-exhausted budget', async () => {
    const chain = await buildChain('pb031-budget');
    const limits = {
      maxResearchRounds: 4,
      maxDelegationDepth: 1,
      maxTokens: 1000,
      maxToolCalls: 1,
      maxElapsedMs: 600000,
      maxEstimatedCostUsd: 0,
    };
    const exhausted = {
      totals: {
        researchRounds: 0,
        inputTokens: 0,
        outputTokens: 0,
        toolCalls: 1,
        elapsedMs: 0,
        estimatedCostUsd: 0,
      },
      exhaustion: {
        kind: 'budget-limit-reached' as const,
        limit: 'maxToolCalls' as const,
        limitValue: 1,
        observed: 1,
        totals: {
          researchRounds: 0,
          inputTokens: 0,
          outputTokens: 0,
          toolCalls: 1,
          elapsedMs: 0,
          estimatedCostUsd: 0,
        },
        message: 'maxToolCalls exhausted',
        occurredAt: AT,
      },
    };
    const runtime = scripted(chain, () => ({ packets: honestPackets(chain) }));
    await runtime.start();
    const run = await runSiteParcelResearch(chain.workspacePath, runtime, {
      taskId: chain.taskId,
      fieldIds: FIELDS,
      locationPath: chain.locationPath,
      parcelPath: chain.parcelPath,
      gisPath: chain.gisPath,
      limits,
      resumeFrom: exhausted,
      retrievedOn: RETRIEVED_ON,
    });
    expect(run.status).toBe('budget-limited');
    if (run.status !== 'budget-limited') return;
    expect(run.reason).toMatch(/not launched/);
    expect(runtime.delegations).toHaveLength(0);
    expect(run.budget.exhaustedBy).toBe('maxToolCalls');
  });

  it('rejects a configuration that could never run, before anything is built', async () => {
    const chain = await buildChain('pb031-config');
    const runtime = scripted(chain, () => ({ packets: honestPackets(chain) }));
    await runtime.start();
    // A tool outside the role's `read`-only policy.
    await expect(
      runSiteParcelResearch(chain.workspacePath, runtime, {
        taskId: chain.taskId,
        fieldIds: FIELDS,
        tools: ['read', 'bash'],
        locationPath: chain.locationPath,
        parcelPath: chain.parcelPath,
        gisPath: chain.gisPath,
        retrievedOn: RETRIEVED_ON,
      }),
    ).rejects.toBeInstanceOf(SiteParcelConfigError);
    // An offset-less retrievedOn would break machine-independent identity.
    await expect(
      runSiteParcelResearch(chain.workspacePath, runtime, {
        taskId: chain.taskId,
        fieldIds: FIELDS,
        locationPath: chain.locationPath,
        parcelPath: chain.parcelPath,
        gisPath: chain.gisPath,
        retrievedOn: '2026-10-25T10:00:00',
      }),
    ).rejects.toThrow(/offset-bearing/);
    // Field IDs outside the saved request fail loudly.
    await expect(
      runSiteParcelResearch(chain.workspacePath, runtime, {
        taskId: chain.taskId,
        fieldIds: ['physical.topography'],
        locationPath: chain.locationPath,
        parcelPath: chain.parcelPath,
        gisPath: chain.gisPath,
        retrievedOn: RETRIEVED_ON,
      }),
    ).rejects.toThrow(/must be requested fields/);
    expect(runtime.delegations).toHaveLength(0);
  });
});

describe('PB-031 role policy', () => {
  it('launches the site-parcel-researcher with exactly the assignment tools', async () => {
    const chain = await buildChain('pb031-launch-tools');
    const runtime = scripted(chain, () => ({ packets: honestPackets(chain) }));
    await runtime.start();
    await runSiteParcelResearch(chain.workspacePath, runtime, {
      taskId: chain.taskId,
      fieldIds: FIELDS,
      locationPath: chain.locationPath,
      parcelPath: chain.parcelPath,
      gisPath: chain.gisPath,
      retrievedOn: RETRIEVED_ON,
    });
    expect(runtime.delegations).toHaveLength(1);
    const delegation = runtime.delegations[0]!;
    expect(delegation.role).toBe('site-parcel-researcher');
    expect(delegation.delegationDepth).toBe(1);
    expect(delegation.toolAllowlist).toEqual([...SITE_PARCEL_RESEARCH_TOOLS]);
    expect(delegation.task).toMatch(/SITE AND PARCEL RESEARCH ASSIGNMENT/);
    expect(delegation.task).toMatch(/PB-026/);
  });
});

describe('canonical provenance construction', () => {
  const assignmentBase = {
    formatVersion: 'site-parcel-research-assignment-1' as const,
    taskId: 'pb031-builder-task',
    role: 'site-parcel-researcher',
    fieldIds: ['parcel.gross_acres'],
    objective: 'Builder test',
    subject: {
      apn: '0123-456-789',
      address: null,
      jurisdiction: null,
      county: null,
      state: null,
      coordinates: null,
    },
    tools: ['read'],
    expectedResult: 'site-parcel-research-1' as const,
    budget: {
      maxResearchRounds: 4,
      maxDelegationDepth: 1,
      maxTokens: 100000,
      maxToolCalls: 200,
      maxElapsedMs: 600000,
      maxEstimatedCostUsd: 0,
    },
    jurisdictions: ['Example County'],
    jurisdictionProposals: null,
    parcelProposals: null,
    gisProposals: null,
    existingEvidence: [],
    retrievedOn: RETRIEVED_ON,
    createdAt: AT,
  };

  it('makes a resolver passage without the serialized value quotable', () => {
    const assignment = {
      ...assignmentBase,
      parcelProposals: {
        outcome: 'found' as const,
        artifactPath:
          'research/parcel-assessor/assessor-b'.padEnd(
            'research/parcel-assessor/assessor-'.length + 64,
            'b',
          ) + '.json',
        sources: [
          {
            sourceIndex: 0,
            citation: 'Synthetic assessor (fictional)',
            publisher: 'Example County Assessor',
          },
        ],
        fields: {
          'parcel.gross_acres': [
            {
              value: '12,30',
              sourceIndex: 0,
              supportingPassage: 'The parcel borders a regulated waterway.',
            },
          ],
        },
        conflicts: [],
        outOfScope: [],
      },
    };
    const parcelArtifact = {
      resolverName: 'fixture-assessor',
      retrievedOn: RETRIEVED_ON,
      result: {
        kind: 'found' as const,
        sources: [
          {
            citation: 'Synthetic assessor (fictional)',
            publisher: 'Example County Assessor',
            outputSource: {
              sourceType: 'county-assessor',
              title: 'Synthetic assessor record (fictional)',
              locator: 'fixture://assessor/prose',
              primary: true,
            },
          },
        ],
        fields: assignment.parcelProposals.fields,
        conflicts: [],
        outOfScope: [],
      },
    };
    const support = buildSiteParcelResearchSupport(assignment, null, parcelArtifact, null);
    const source = [...support.sources.values()].find(
      (candidate) => candidate.publisher === 'Example County Assessor',
    )!;
    const entry = support.entries.get(source.sourceId)![0]!;
    // The prose alone does not carry the serialized value; the entry must.
    expect(entry.passage).toContain('The parcel borders a regulated waterway.');
    expect(entry.passage).toContain('recorded value: 12,30');
    // And the entry is bound to its field.
    expect(entry.fieldId).toBe('parcel.gross_acres');
  });

  it('keeps a resolver passage that already carries the serialized value verbatim', () => {
    const assignment = {
      ...assignmentBase,
      parcelProposals: {
        outcome: 'found' as const,
        artifactPath:
          'research/parcel-assessor/assessor-c'.padEnd(
            'research/parcel-assessor/assessor-'.length + 64,
            'c',
          ) + '.json',
        sources: [
          {
            sourceIndex: 0,
            citation: 'Synthetic assessor (fictional)',
            publisher: 'Example County Assessor',
          },
        ],
        fields: {
          'parcel.gross_acres': [
            {
              value: '0.25',
              sourceIndex: 0,
              supportingPassage: 'Lot size: 0.25 acres',
            },
          ],
        },
        conflicts: [],
        outOfScope: [],
      },
    };
    const parcelArtifact = {
      resolverName: 'fixture-assessor',
      retrievedOn: RETRIEVED_ON,
      result: {
        kind: 'found' as const,
        sources: [
          {
            citation: 'Synthetic assessor (fictional)',
            publisher: 'Example County Assessor',
            outputSource: {
              sourceType: 'county-assessor',
              title: 'Synthetic assessor record (fictional)',
              locator: 'fixture://assessor/verbatim',
              primary: true,
            },
          },
        ],
        fields: assignment.parcelProposals.fields,
        conflicts: [],
        outOfScope: [],
      },
    };
    const support = buildSiteParcelResearchSupport(assignment, null, parcelArtifact, null);
    const source = [...support.sources.values()].find(
      (candidate) => candidate.publisher === 'Example County Assessor',
    )!;
    const entry = support.entries.get(source.sourceId)![0]!;
    expect(entry.passage).toBe('Lot size: 0.25 acres');
  });
});
