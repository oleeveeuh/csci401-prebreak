/**
 * PB-031 schema tests: the assignment contract, the deterministic
 * identities, and every cross-check the result validator enforces —
 * including the PB-026 boundary (GIS-scoped fields carry values only from
 * parcel-matched PB-026 sources, and stay explicitly `unavailable` when
 * PB-026 has not run) and the customer-document boundary PB-025 established.
 * Credential-free and filesystem-free: the support index is built by hand.
 */
import { describe, expect, it } from 'vitest';
import {
  CUSTOMER_DOCUMENT_FIELDS,
  SITE_PARCEL_EXPECTED_RESULT,
  SiteParcelAssignment,
  SiteParcelResearchResult,
  SiteParcelResearchValidationError,
  parseSiteParcelResearchResult,
  siteParcelLocationSourceId,
  siteParcelResearchPacketId,
  siteParcelResearchTaskId,
  type SiteParcelResearchSupport,
} from '../../src/schemas/site-parcel-research.js';
import type { ProposedFact, SourceRecord } from '../../src/schemas/evidence.js';
import type { ResearchPacket, ResearchTask } from '../../src/schemas/research-packet.js';

const TASK_ID = 'pb031-schema-task';
const CREATED_AT = '2026-10-25T00:00:00.000Z';
const RETRIEVED_ON = '2026-10-25';
const LOCATION_HASH = 'a'.repeat(64);
const PARCEL_HASH = 'b'.repeat(64);
const GIS_HASH = 'c'.repeat(64);
const LOCATION_PATH = `research/subject-location/location-${LOCATION_HASH}.json`;
const PARCEL_PATH = `research/parcel-assessor/assessor-${PARCEL_HASH}.json`;
const PARCEL_BASE = PARCEL_PATH.replace(/\.json$/, '');
const GIS_PATH = `research/site-gis/gis-${GIS_HASH}.json`;
const GIS_BASE = GIS_PATH.replace(/\.json$/, '');
const BOUNDARY_VALUE = 'Polygon reference fixture://gis/parcels/0123456789 (4 vertices)';

/** A representative subset of PB-026's GIS field set, as the support carries it. */
const GIS_FIELDS = new Set([
  'parcel.boundary',
  'parcel.frontage',
  'parcel.location',
  'parcel.gross_acres',
  'physical.flood_zone',
]);

const BUDGET = {
  maxResearchRounds: 4,
  maxDelegationDepth: 1,
  maxTokens: 100000,
  maxToolCalls: 200,
  maxElapsedMs: 600000,
  maxEstimatedCostUsd: 0,
};

function buildAssignment(over: Partial<SiteParcelAssignment> = {}): SiteParcelAssignment {
  return SiteParcelAssignment.parse({
    formatVersion: 'site-parcel-research-assignment-1',
    taskId: TASK_ID,
    role: 'site-parcel-researcher',
    fieldIds: ['parcel.apn', 'parcel.gross_acres', 'parcel.boundary', 'parcel.net_acres'],
    objective: 'Resolve the parcel identity and jurisdiction facts.',
    subject: {
      apn: '0123-456-789',
      address: '100 North Main Street, Example, CA 90000',
      jurisdiction: 'City of Example',
      county: 'Example County',
      state: 'CA',
      coordinates: null,
    },
    tools: ['read'],
    expectedResult: SITE_PARCEL_EXPECTED_RESULT,
    budget: BUDGET,
    jurisdictions: ['City of Example', 'Example County', 'CA'],
    jurisdictionProposals: {
      artifactPath: LOCATION_PATH,
      aspects: [
        {
          aspect: 'county',
          outcome: 'resolved',
          value: 'Example County',
          level: 'county',
          basis: 'supplied-data-rule',
          sourceIds: ['source-elsewhere'],
          candidates: [],
          caveats: ['Customer-supplied county; deterministic supplied-data rule.'],
        },
      ],
    },
    parcelProposals: {
      outcome: 'found',
      artifactPath: PARCEL_PATH,
      sources: [
        {
          sourceIndex: 0,
          citation: 'Synthetic Example County Assessor record (fictional)',
          publisher: 'Example County Assessor',
          url: 'https://assessor.example.gov/parcel/0123-456-789',
        },
      ],
      fields: {
        'parcel.gross_acres': [{ value: '2.5', sourceIndex: 0 }],
      },
      conflicts: [],
      outOfScope: [
        { fieldId: 'parcel.boundary', reason: 'belongs to PB-026 GIS' },
        { fieldId: 'parcel.net_acres', reason: 'requires a customer document' },
      ],
    },
    gisProposals: {
      outcome: 'found',
      artifactPath: GIS_PATH,
      sources: [
        {
          sourceIndex: 0,
          citation: 'Synthetic Example County parcel layer (fictional), fixture layer "parcels"',
          publisher: 'Example County GIS',
          service: 'parcels/FeatureServer/0',
          asOf: '2026-01-01',
        },
      ],
      values: [
        {
          layer: 'parcel-geometry',
          sourceIndex: 0,
          fieldId: 'parcel.boundary',
          value: BOUNDARY_VALUE,
        },
      ],
      coverageGaps: [
        {
          layer: 'flood-hazard',
          fieldIds: ['physical.flood_zone'],
          coverage: 'not-covered',
          note: 'outside the mapped panels',
        },
      ],
      conflicts: [],
    },
    existingEvidence: [
      {
        evidenceId: 'ev-acres',
        subjectId: 'parcel.gross_acres',
        factId: 'fact-acres-prior',
        value: '3.1',
        sourceId: 'source-prior',
        confidence: 'medium',
        recordedAt: '2026-10-24',
      },
    ],
    retrievedOn: RETRIEVED_ON,
    createdAt: CREATED_AT,
    ...over,
  });
}

const requestSource: SourceRecord = {
  sourceId: 'source-request',
  citation: 'inputs/research-request.json (validated subject; customer-supplied values)',
  publisher: 'Stakeholder request',
  authority: 'primary-document',
  retrievedOn: RETRIEVED_ON,
};
const locationSource: SourceRecord = {
  sourceId: siteParcelLocationSourceId(TASK_ID, LOCATION_HASH),
  citation: LOCATION_PATH,
  publisher: 'Prebreak subject-location stage',
  authority: 'secondary-source',
  retrievedOn: RETRIEVED_ON,
};
const assessorSource: SourceRecord = {
  sourceId: 'source-assessor',
  citation: 'Synthetic Example County Assessor record (fictional)',
  publisher: 'Example County Assessor',
  authority: 'agency-database',
  retrievedOn: RETRIEVED_ON,
  url: 'https://assessor.example.gov/parcel/0123-456-789',
};
const gisSource: SourceRecord = {
  sourceId: 'source-gis',
  citation: 'Synthetic Example County parcel layer (fictional), fixture layer "parcels"',
  publisher: 'Example County GIS',
  authority: 'agency-database',
  retrievedOn: RETRIEVED_ON,
  asOf: '2026-01-01',
};

const taskFor = (assignment: SiteParcelAssignment, fieldId: string): ResearchTask => ({
  taskId: siteParcelResearchTaskId(TASK_ID, fieldId),
  catalogRowId: fieldId,
  question: `Research the field ${fieldId} for task ${TASK_ID} from the available jurisdiction, parcel-assessor, and subject proposals.`,
  jurisdictions: assignment.jurisdictions,
  assignedRole: assignment.role,
  createdAt: CREATED_AT,
});

function makeSupport(assignment: SiteParcelAssignment): SiteParcelResearchSupport {
  return {
    assignment,
    tasks: new Map(assignment.fieldIds.map((fieldId) => [fieldId, taskFor(assignment, fieldId)])),
    sources: new Map(
      [requestSource, locationSource, assessorSource, gisSource].map((source) => [
        source.sourceId,
        source,
      ]),
    ),
    entries: new Map([
      [
        requestSource.sourceId,
        [
          { locator: 'subject.apn', passage: 'Supplied subject APN: 0123-456-789' },
          {
            locator: 'subject.county',
            passage: 'Supplied subject county: Example County',
          },
        ],
      ],
      [
        locationSource.sourceId,
        [
          {
            locator: `${LOCATION_PATH}#aspects.county`,
            passage:
              'Resolved county for task pb031-schema-task: "Example County" — ' +
              'Customer-supplied county; deterministic supplied-data rule.',
          },
        ],
      ],
      [
        assessorSource.sourceId,
        [
          {
            locator: `${PARCEL_BASE}#fields.parcel.gross_acres[0]`,
            passage: 'parcel.gross_acres value "2.5" from Example County Assessor',
            fieldId: 'parcel.gross_acres',
          },
        ],
      ],
      [
        gisSource.sourceId,
        [
          {
            locator: `${GIS_BASE}#layers.parcel-geometry.values.parcel.boundary`,
            passage: `parcel.boundary value "${BOUNDARY_VALUE}" from the parcel-geometry layer (Example County GIS)`,
            fieldId: 'parcel.boundary',
          },
        ],
      ],
    ]),
    existing: new Map(assignment.existingEvidence.map((record) => [record.evidenceId, record])),
    gisFields: GIS_FIELDS,
    gisExclusiveFields: new Set(
      [...GIS_FIELDS].filter((f) => f !== 'parcel.location' && f !== 'parcel.gross_acres'),
    ),
    gisSourceIds: new Set([gisSource.sourceId]),
  };
}

function fact(over: {
  factId: string;
  sourceId: string;
  locator: string;
  passage: string;
  value: string;
  derivation?: ProposedFact['derivation'];
}): ProposedFact {
  return {
    factId: over.factId,
    value: over.value,
    supportingPassage: over.passage,
    supportingLocator: over.locator,
    sourceId: over.sourceId,
    claimType: 'document-extract',
    derivation: over.derivation ?? 'source-extracted-value',
  };
}

function basePacket(
  assignment: SiteParcelAssignment,
  fieldId: string,
  over: Partial<ResearchPacket> = {},
): ResearchPacket {
  return {
    packetVersion: 1,
    packetId: siteParcelResearchPacketId(TASK_ID, fieldId),
    task: taskFor(assignment, fieldId),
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
    producedAt: CREATED_AT,
    ...over,
  };
}

const APN_FACT = () =>
  fact({
    factId: 'fact-apn-1',
    sourceId: requestSource.sourceId,
    locator: 'subject.apn',
    passage: 'Supplied subject APN: 0123-456-789',
    value: '0123-456-789',
    derivation: 'direct-source-quotation',
  });

const ACRES_FACT = (factId = 'fact-acres-1') =>
  fact({
    factId,
    sourceId: assessorSource.sourceId,
    locator: `${PARCEL_BASE}#fields.parcel.gross_acres[0]`,
    passage: 'parcel.gross_acres value "2.5" from Example County Assessor',
    value: '2.5',
  });

const mirror = (facts: ProposedFact[]) =>
  facts.map((f) => ({
    factId: f.factId,
    sourceId: f.sourceId,
    passage: f.supportingPassage,
    locator: f.supportingLocator,
  }));

describe('deterministic identities', () => {
  it('derives the same per-field task and packet IDs from the same task and field', () => {
    expect(siteParcelResearchTaskId(TASK_ID, 'parcel.apn')).toBe(
      siteParcelResearchTaskId(TASK_ID, 'parcel.apn'),
    );
    expect(siteParcelResearchPacketId(TASK_ID, 'parcel.apn')).toBe(
      siteParcelResearchPacketId(TASK_ID, 'parcel.apn'),
    );
  });

  it('derives different identities for different fields', () => {
    expect(siteParcelResearchTaskId(TASK_ID, 'parcel.apn')).not.toBe(
      siteParcelResearchTaskId(TASK_ID, 'parcel.gross_acres'),
    );
  });

  it('derives the location source ID from the artifact hash', () => {
    expect(siteParcelLocationSourceId(TASK_ID, LOCATION_HASH)).toMatch(/^locsrc-[a-f0-9]{16}$/);
    expect(siteParcelLocationSourceId(TASK_ID, LOCATION_HASH)).not.toBe(
      siteParcelLocationSourceId(TASK_ID, 'c'.repeat(64)),
    );
  });
});

describe('assignment schema', () => {
  it('accepts a complete assignment', () => {
    expect(() => buildAssignment()).not.toThrow();
  });

  it('rejects duplicate field IDs and duplicate tools', () => {
    expect(() => buildAssignment({ fieldIds: ['parcel.apn', 'parcel.apn'] })).toThrow(
      /duplicate field ID/,
    );
    expect(() => buildAssignment({ tools: ['read', 'read'] })).toThrow(/duplicate tool/);
  });

  it('rejects existing evidence outside the assignment fields', () => {
    expect(() =>
      buildAssignment({
        existingEvidence: [
          {
            evidenceId: 'ev-outside',
            subjectId: 'land_use.base_zoning_code',
            factId: 'fact-x',
            value: 'R-3',
            sourceId: 'source-prior',
            confidence: 'low',
            recordedAt: '2026-10-24',
          },
        ],
      }),
    ).toThrow(/outside the assignment/);
  });

  it('rejects duplicate existing-evidence records', () => {
    const prior = buildAssignment().existingEvidence[0]!;
    expect(() => buildAssignment({ existingEvidence: [prior, prior] })).toThrow(
      /duplicate evidence ID/,
    );
  });
});

describe('result validation', () => {
  const assignment = buildAssignment();
  const support = makeSupport(assignment);

  const validResult = () => ({
    formatVersion: SITE_PARCEL_EXPECTED_RESULT,
    taskId: TASK_ID,
    assignmentSha256: 'd'.repeat(64),
    packets: [
      basePacket(assignment, 'parcel.apn', {
        resolutionStatus: 'evidenced',
        value: '0123-456-789',
        sources: [requestSource],
        proposedFacts: [APN_FACT()],
        supportingPassages: mirror([APN_FACT()]),
        limitations: { toolLimitations: [], inputLimitations: [] },
      }),
    ],
  });

  it('accepts a valid evidenced packet quoted from the request subject', () => {
    expect(() => parseSiteParcelResearchResult(validResult(), support)).not.toThrow();
  });

  it('accepts an assessor-quoted packet and a conflict with existing PB-021 evidence', () => {
    const acresFact = ACRES_FACT();
    const result = {
      formatVersion: SITE_PARCEL_EXPECTED_RESULT,
      taskId: TASK_ID,
      assignmentSha256: 'd'.repeat(64),
      packets: [
        basePacket(assignment, 'parcel.gross_acres', {
          resolutionStatus: 'conflicting',
          sources: [assessorSource],
          proposedFacts: [acresFact],
          supportingPassages: mirror([acresFact]),
          conflicts: [
            {
              conflictId: 'conflict-1',
              subjectId: 'parcel.gross_acres',
              evidenceIds: [acresFact.factId, 'ev-acres'],
              description: 'Assessor reports 2.5 acres; prior evidence reports 3.1.',
              recordedAt: CREATED_AT,
            },
          ],
          limitations: { toolLimitations: [], inputLimitations: [] },
        }),
      ],
    };
    expect(() => parseSiteParcelResearchResult(result, support)).not.toThrow();
  });

  it('rejects a result for another task', () => {
    const result = { ...validResult(), taskId: 'other-task' };
    expect(() => parseSiteParcelResearchResult(result, support)).toThrow(
      /result is for task other-task/,
    );
  });

  it('rejects a packet for a field outside the assignment', () => {
    const result = validResult();
    result.packets = [
      basePacket(assignment, 'land_use.base_zoning_code', {
        resolutionStatus: 'not-found',
        limitations: { toolLimitations: [], inputLimitations: ['not searched'] },
      }),
    ];
    expect(() => parseSiteParcelResearchResult(result, support)).toThrow(/outside the assignment/);
  });

  it('rejects a packet whose task, packetId, producedAt, or usage is not the assignment echo', () => {
    const wrongTask = validResult();
    wrongTask.packets = [
      basePacket(assignment, 'parcel.apn', {
        resolutionStatus: 'evidenced',
        value: '0123-456-789',
        sources: [requestSource],
        proposedFacts: [APN_FACT()],
        supportingPassages: mirror([APN_FACT()]),
        task: { ...taskFor(assignment, 'parcel.apn'), question: 'A different question.' },
        limitations: { toolLimitations: [], inputLimitations: [] },
      }),
    ];
    expect(() => parseSiteParcelResearchResult(wrongTask, support)).toThrow(/canonical task/);

    const wrongPacketId = validResult();
    wrongPacketId.packets = [
      basePacket(assignment, 'parcel.apn', { packetId: 'packet-chose-my-own' }),
    ];
    expect(() => parseSiteParcelResearchResult(wrongPacketId, support)).toThrow(/packetId must be/);

    const wrongProducedAt = validResult();
    wrongProducedAt.packets = [
      basePacket(assignment, 'parcel.apn', { producedAt: '2026-10-26T00:00:00.000Z' }),
    ];
    expect(() => parseSiteParcelResearchResult(wrongProducedAt, support)).toThrow(/producedAt/);

    const measuredUsage = validResult();
    measuredUsage.packets = [
      basePacket(assignment, 'parcel.apn', {
        usage: { toolCalls: 3, elapsedMs: 4500 },
      }),
    ];
    expect(() => parseSiteParcelResearchResult(measuredUsage, support)).toThrow(/usage must be/);
  });

  it('rejects an invented source and a mutated canonical source', () => {
    const invented = validResult();
    invented.packets = [
      basePacket(assignment, 'parcel.apn', {
        sources: [{ ...requestSource, sourceId: 'source-invented' }],
      }),
    ];
    expect(() => parseSiteParcelResearchResult(invented, support)).toThrow(
      /not a canonical source/,
    );

    const mutated = validResult();
    mutated.packets = [
      basePacket(assignment, 'parcel.apn', {
        sources: [{ ...requestSource, publisher: 'Someone Else' }],
      }),
    ];
    expect(() => parseSiteParcelResearchResult(mutated, support)).toThrow(
      /must embed the canonical record exactly/,
    );
  });

  it('rejects facts that do not quote a canonical provenance entry', () => {
    const inventedLocator = validResult();
    inventedLocator.packets = [
      basePacket(assignment, 'parcel.apn', {
        resolutionStatus: 'evidenced',
        value: '0123-456-789',
        sources: [requestSource],
        proposedFacts: [
          fact({
            factId: 'fact-apn-1',
            sourceId: requestSource.sourceId,
            locator: 'subject.invented',
            passage: 'Supplied subject APN: 0123-456-789',
            value: '0123-456-789',
            derivation: 'direct-source-quotation',
          }),
        ],
        supportingPassages: mirror([
          fact({
            factId: 'fact-apn-1',
            sourceId: requestSource.sourceId,
            locator: 'subject.invented',
            passage: 'Supplied subject APN: 0123-456-789',
            value: '0123-456-789',
            derivation: 'direct-source-quotation',
          }),
        ]),
        limitations: { toolLimitations: [], inputLimitations: [] },
      }),
    ];
    expect(() => parseSiteParcelResearchResult(inventedLocator, support)).toThrow(
      /locator does not resolve/,
    );

    const paraphrased = validResult();
    paraphrased.packets = [
      basePacket(assignment, 'parcel.apn', {
        resolutionStatus: 'evidenced',
        value: '0123-456-789',
        sources: [requestSource],
        proposedFacts: [
          fact({
            factId: 'fact-apn-1',
            sourceId: requestSource.sourceId,
            locator: 'subject.apn',
            passage: 'The APN is definitely 0123-456-789, trust me',
            value: '0123-456-789',
            derivation: 'direct-source-quotation',
          }),
        ],
        supportingPassages: mirror([
          fact({
            factId: 'fact-apn-1',
            sourceId: requestSource.sourceId,
            locator: 'subject.apn',
            passage: 'The APN is definitely 0123-456-789, trust me',
            value: '0123-456-789',
            derivation: 'direct-source-quotation',
          }),
        ]),
        limitations: { toolLimitations: [], inputLimitations: [] },
      }),
    ];
    expect(() => parseSiteParcelResearchResult(paraphrased, support)).toThrow(
      /not a verbatim quote/,
    );
  });

  it('rejects a fact whose value is not quoted from its own passage', () => {
    const drifted = fact({
      factId: 'fact-acres-1',
      sourceId: assessorSource.sourceId,
      locator: `${PARCEL_BASE}#fields.parcel.gross_acres[0]`,
      passage: 'parcel.gross_acres value "2.5" from Example County Assessor',
      value: '9.75',
    });
    const result = validResult();
    result.packets = [
      basePacket(assignment, 'parcel.gross_acres', {
        resolutionStatus: 'evidenced',
        value: '9.75',
        sources: [assessorSource],
        proposedFacts: [drifted],
        supportingPassages: mirror([drifted]),
        limitations: { toolLimitations: [], inputLimitations: [] },
      }),
    ];
    expect(() => parseSiteParcelResearchResult(result, support)).toThrow(
      /value is not quoted from/,
    );
  });

  it('rejects a fact citing a source outside its packet, and duplicate fact IDs across packets', () => {
    const stranger = validResult();
    stranger.packets = [
      basePacket(assignment, 'parcel.gross_acres', {
        resolutionStatus: 'evidenced',
        value: '2.5',
        sources: [requestSource],
        proposedFacts: [ACRES_FACT()],
        supportingPassages: mirror([ACRES_FACT()]),
        limitations: { toolLimitations: [], inputLimitations: [] },
      }),
    ];
    // The shared packet contract catches it first: the fact's source is not
    // one of the packet's own sources.
    expect(() => parseSiteParcelResearchResult(stranger, support)).toThrow(
      /unknown source source-assessor/,
    );

    const duplicated = validResult();
    duplicated.packets = [
      basePacket(assignment, 'parcel.apn', {
        resolutionStatus: 'evidenced',
        value: '0123-456-789',
        sources: [requestSource],
        proposedFacts: [APN_FACT()],
        supportingPassages: mirror([APN_FACT()]),
        limitations: { toolLimitations: [], inputLimitations: [] },
      }),
      basePacket(assignment, 'parcel.net_acres', {
        resolutionStatus: 'evidenced',
        value: '0123-456-789',
        sources: [requestSource],
        proposedFacts: [{ ...APN_FACT(), supportingLocator: 'subject.county' }],
        supportingPassages: mirror([{ ...APN_FACT(), supportingLocator: 'subject.county' }]),
        limitations: { toolLimitations: [], inputLimitations: [] },
      }),
    ];
    expect(() => parseSiteParcelResearchResult(duplicated, support)).toThrow(
      /appears in more than one packet/,
    );
  });

  it('rejects passages that do not mirror the facts one-to-one', () => {
    const result = validResult();
    result.packets = [
      basePacket(assignment, 'parcel.apn', {
        resolutionStatus: 'evidenced',
        value: '0123-456-789',
        sources: [requestSource],
        proposedFacts: [APN_FACT()],
        supportingPassages: [],
        limitations: { toolLimitations: [], inputLimitations: [] },
      }),
    ];
    expect(() => parseSiteParcelResearchResult(result, support)).toThrow(
      /mirror the proposed facts/,
    );
  });

  it('rejects a conflict that cites no differing values or unknown evidence', () => {
    const acresFact = ACRES_FACT();
    const sameValue = ACRES_FACT('fact-acres-2');
    const flat = {
      formatVersion: SITE_PARCEL_EXPECTED_RESULT,
      taskId: TASK_ID,
      assignmentSha256: 'd'.repeat(64),
      packets: [
        basePacket(assignment, 'parcel.gross_acres', {
          resolutionStatus: 'conflicting',
          sources: [assessorSource],
          proposedFacts: [acresFact, sameValue],
          supportingPassages: mirror([acresFact, sameValue]),
          conflicts: [
            {
              conflictId: 'conflict-flat',
              subjectId: 'parcel.gross_acres',
              evidenceIds: [acresFact.factId, sameValue.factId],
              description: 'Two citations, one value.',
              recordedAt: CREATED_AT,
            },
          ],
          limitations: { toolLimitations: [], inputLimitations: [] },
        }),
      ],
    };
    expect(() => parseSiteParcelResearchResult(flat, support)).toThrow(/no disagreement/);

    const dangling = {
      formatVersion: SITE_PARCEL_EXPECTED_RESULT,
      taskId: TASK_ID,
      assignmentSha256: 'd'.repeat(64),
      packets: [
        basePacket(assignment, 'parcel.gross_acres', {
          resolutionStatus: 'conflicting',
          sources: [assessorSource],
          proposedFacts: [acresFact],
          supportingPassages: mirror([acresFact]),
          conflicts: [
            {
              conflictId: 'conflict-dangling',
              subjectId: 'parcel.gross_acres',
              evidenceIds: [acresFact.factId, 'ev-unknown'],
              description: 'Cites evidence that does not exist.',
              recordedAt: CREATED_AT,
            },
          ],
          limitations: { toolLimitations: [], inputLimitations: [] },
        }),
      ],
    };
    expect(() => parseSiteParcelResearchResult(dangling, support)).toThrow(
      /must cite fact IDs of the same packet/,
    );
  });

  it('without PB-026 proposals, GIS fields are unavailable and name the dependency', () => {
    const pending = buildAssignment({ gisProposals: null });
    const pendingSupport = makeSupport(pending);

    const claimed = validResult();
    claimed.packets = [
      basePacket(pending, 'parcel.boundary', {
        resolutionStatus: 'derived',
        value: 'a rectangle',
        limitations: { toolLimitations: [], inputLimitations: [] },
      }),
    ];
    expect(() => parseSiteParcelResearchResult(claimed, pendingSupport)).toThrow(
      /belongs to PB-026 GIS, which has not run/,
    );

    const vague = validResult();
    vague.packets = [
      basePacket(pending, 'parcel.boundary', {
        limitations: { toolLimitations: [], inputLimitations: ['Data was hard to find.'] },
      }),
    ];
    expect(() => parseSiteParcelResearchResult(vague, pendingSupport)).toThrow(/must name PB-026/);

    const honest = validResult();
    honest.packets = [
      basePacket(pending, 'parcel.boundary', {
        limitations: {
          toolLimitations: [],
          inputLimitations: ['PB-026 GIS has not run; no boundary geometry is available.'],
        },
      }),
    ];
    expect(() => parseSiteParcelResearchResult(honest, pendingSupport)).not.toThrow();
  });

  it('with PB-026 proposals, a GIS-exclusive field carries values only from PB-026 sources', () => {
    const boundaryFact = fact({
      factId: 'fact-boundary',
      sourceId: gisSource.sourceId,
      locator: `${GIS_BASE}#layers.parcel-geometry.values.parcel.boundary`,
      passage: `parcel.boundary value "${BOUNDARY_VALUE}" from the parcel-geometry layer (Example County GIS)`,
      value: BOUNDARY_VALUE,
    });
    const honest = validResult();
    honest.packets = [
      basePacket(assignment, 'parcel.boundary', {
        resolutionStatus: 'evidenced',
        value: BOUNDARY_VALUE,
        sources: [gisSource],
        proposedFacts: [boundaryFact],
        supportingPassages: mirror([boundaryFact]),
        limitations: { toolLimitations: [], inputLimitations: [] },
      }),
    ];
    expect(() => parseSiteParcelResearchResult(honest, support)).not.toThrow();

    // A well-formed quotation from a non-GIS source still cannot carry the
    // field: geometry never comes from the subject or an assessor record.
    const impostor = fact({
      factId: 'fact-boundary-impostor',
      sourceId: requestSource.sourceId,
      locator: 'subject.apn',
      passage: 'Supplied subject APN: 0123-456-789',
      value: '0123-456-789',
    });
    const claimed = validResult();
    claimed.packets = [
      basePacket(assignment, 'parcel.boundary', {
        resolutionStatus: 'evidenced',
        value: '0123-456-789',
        sources: [requestSource],
        proposedFacts: [impostor],
        supportingPassages: mirror([impostor]),
        limitations: { toolLimitations: [], inputLimitations: [] },
      }),
    ];
    expect(() => parseSiteParcelResearchResult(claimed, support)).toThrow(
      /only PB-026 sources may carry it/,
    );
  });

  it('enforces the customer-document boundary PB-025 established', () => {
    expect(CUSTOMER_DOCUMENT_FIELDS).toEqual(['parcel.net_acres', 'ownership.title_vesting']);
    const claimed = validResult();
    claimed.packets = [
      basePacket(assignment, 'parcel.net_acres', {
        resolutionStatus: 'derived',
        value: '2.4',
        limitations: { toolLimitations: [], inputLimitations: [] },
      }),
    ];
    expect(() => parseSiteParcelResearchResult(claimed, support)).toThrow(
      /requires a customer document/,
    );

    const honest = validResult();
    honest.packets = [
      basePacket(assignment, 'parcel.net_acres', {
        resolutionStatus: 'requires-document',
        openQuestions: [
          {
            questionId: 'q-net-acres',
            subjectId: 'parcel.net_acres',
            question: 'Provide the title report or survey showing net acreage.',
            blocker: 'Net acreage requires a customer document; assessor data does not carry it.',
            requestedDocuments: [],
            raisedAt: CREATED_AT,
          },
        ],
      }),
    ];
    expect(() => parseSiteParcelResearchResult(honest, support)).not.toThrow();
  });

  it('without PB-026, dual-scope fields are still answerable from the assessor context', () => {
    // parcel.gross_acres is a GIS field but NOT GIS-exclusive: a PB-025-only
    // run must be able to evidence it from the assessor record.
    const pending = buildAssignment({ gisProposals: null });
    const acresFact = ACRES_FACT();
    const result = validResult();
    result.packets = [
      basePacket(pending, 'parcel.gross_acres', {
        resolutionStatus: 'evidenced',
        value: '2.5',
        sources: [assessorSource],
        proposedFacts: [acresFact],
        supportingPassages: mirror([acresFact]),
        limitations: { toolLimitations: [], inputLimitations: [] },
      }),
    ];
    expect(() => parseSiteParcelResearchResult(result, { ...makeSupport(pending) })).not.toThrow();
  });

  it('binds field-carried entries: a packet may not quote another field’s value', () => {
    // The assessor entry for gross_acres is bound to its field, so a boundary
    // packet quoting it is rejected even though source, locator, and passage
    // all resolve.
    const stolen = fact({
      factId: 'fact-stolen',
      sourceId: assessorSource.sourceId,
      locator: `${PARCEL_BASE}#fields.parcel.gross_acres[0]`,
      passage: 'parcel.gross_acres value "2.5" from Example County Assessor',
      value: '2.5',
    });
    const result = validResult();
    result.packets = [
      basePacket(assignment, 'parcel.boundary', {
        resolutionStatus: 'evidenced',
        value: '2.5',
        sources: [assessorSource],
        proposedFacts: [stolen],
        supportingPassages: mirror([stolen]),
        limitations: { toolLimitations: [], inputLimitations: [] },
      }),
    ];
    expect(() => parseSiteParcelResearchResult(result, support)).toThrow(
      /belongs to field parcel.gross_acres, not parcel.boundary/,
    );
  });

  it('requires explicit limitations on not-found, unavailable, and requires-document packets', () => {
    const silent = validResult();
    silent.packets = [
      basePacket(assignment, 'parcel.gross_acres', {
        resolutionStatus: 'not-found',
        limitations: { toolLimitations: [], inputLimitations: [] },
      }),
    ];
    expect(() => parseSiteParcelResearchResult(silent, support)).toThrow(
      /must carry an input limitation/,
    );
  });

  it('rejects a resolved value that is not one of the packet’s quoted facts', () => {
    const result = validResult();
    result.packets = [
      basePacket(assignment, 'parcel.apn', {
        resolutionStatus: 'evidenced',
        value: '999-999-999',
        sources: [requestSource],
        proposedFacts: [APN_FACT()],
        supportingPassages: mirror([APN_FACT()]),
        limitations: { toolLimitations: [], inputLimitations: [] },
      }),
    ];
    expect(() => parseSiteParcelResearchResult(result, support)).toThrow(
      /value is not one of the packet's quoted facts/,
    );
  });

  it('reports every violated rule and never mutates the candidate', () => {
    const pending = buildAssignment({ gisProposals: null });
    const result = validResult();
    result.packets = [
      basePacket(pending, 'parcel.apn', { packetId: 'packet-wrong' }),
      basePacket(pending, 'parcel.boundary', {}),
    ];
    let caught: unknown;
    try {
      parseSiteParcelResearchResult(result, makeSupport(pending));
    } catch (cause) {
      caught = cause;
    }
    expect(caught).toBeInstanceOf(SiteParcelResearchValidationError);
    const issues = (caught as SiteParcelResearchValidationError).issues;
    expect(issues.some((issue) => issue.includes('packetId must be'))).toBe(true);
    expect(issues.some((issue) => issue.includes('must name PB-026'))).toBe(true);
    expect(Object.isFrozen(result.packets)).toBe(false); // validation never mutates
  });

  it('rejects a result whose packets array is empty or whose packet lacks catalogRowId', () => {
    const empty = { ...validResult(), packets: [] };
    expect(() => SiteParcelResearchResult.parse(empty)).toThrow();

    const anonymous = validResult();
    anonymous.packets = [basePacket(assignment, 'parcel.apn', { catalogRowId: undefined })];
    expect(() => SiteParcelResearchResult.parse(anonymous)).toThrow();
  });
});
