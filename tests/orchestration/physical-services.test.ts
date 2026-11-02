import { describe, expect, it } from 'vitest';
import { PHYSICAL_SERVICES_ROLE } from '../../src/agents/physical-services.js';
import {
  NOT_FOUND_CAVEAT,
  PhysicalServicesAssignment,
  buildPhysicalServicesRequest,
  distinctServicesValues,
  physicalServicesAssignmentHash,
  servicesValuesAgree,
  validatePhysicalServicesResult,
  type PhysicalServicesLookup,
  type PhysicalServicesResult,
} from '../../src/orchestration/physical-services.js';
import type { SourceRecord } from '../../src/schemas/evidence.js';
import { parseResearchPacket } from '../../src/schemas/research-packet.js';

const PRODUCED_AT = '2026-11-02';
const ARTIFACT = `research/site-services/services-${'a'.repeat(64)}.json`;

const waterMap: SourceRecord = {
  sourceId: 'source-water-map',
  citation: 'Synthetic water service-area map (fictional)',
  publisher: 'Example Water District',
  authority: 'agency-database',
  retrievedOn: '2026-10-27',
  asOf: '2026-01-01',
};
const regionalMap: SourceRecord = {
  sourceId: 'source-regional-map',
  citation: 'Synthetic regional water service map (fictional)',
  publisher: 'Synthetic regional water agency',
  authority: 'agency-database',
  retrievedOn: '2026-10-27',
};

function candidate(id: string, source: SourceRecord, value: string) {
  return {
    evidenceId: `evidence-${id}`,
    fact: {
      factId: `fact-${id}`,
      value,
      supportingPassage: `services.water_provider from ${source.publisher}`,
      sourceId: source.sourceId,
      claimType: 'document-extract' as const,
      derivation: 'source-extracted-value' as const,
    },
    source,
  };
}

const supportedLookup: PhysicalServicesLookup = {
  stage: 'PB-027',
  artifactPath: ARTIFACT,
  outcome: 'supported',
  reason: 'supported by 1 source',
  requestedDocuments: [],
  searched: [
    {
      name: waterMap.citation,
      authority: 'agency-database',
      query: 'services.water_provider: supported by 1 source',
      found: true,
    },
  ],
  holdingSources: [],
};

function assignment(
  overrides: {
    fieldId?: string;
    evidence?: unknown[];
    lookup?: Partial<PhysicalServicesLookup>;
    lookupLimitations?: string[];
    role?: string;
  } = {},
) {
  const fieldId = overrides.fieldId ?? 'services.water_provider';
  return PhysicalServicesAssignment.parse({
    packetId: 'physical-services-packet',
    producedAt: PRODUCED_AT,
    task: {
      taskId: 'physical-services-task',
      catalogRowId: fieldId,
      question: `Who provides ${fieldId}?`,
      jurisdictions: ['Example County'],
      assignedRole: overrides.role ?? PHYSICAL_SERVICES_ROLE,
      createdAt: PRODUCED_AT,
    },
    evidence: overrides.evidence ?? [candidate('a', waterMap, 'Example Water District')],
    lookup: { ...supportedLookup, ...overrides.lookup },
    lookupLimitations: overrides.lookupLimitations ?? ['PB-027 ran on the fixture resolver.'],
  });
}

type Packet = PhysicalServicesResult['packet'];
/** A model-free result that echoes the assignment; status and extras are the caller's. */
function result(
  a: PhysicalServicesAssignment,
  overrides: Partial<Packet> & { sha?: string } = {},
): PhysicalServicesResult {
  const { sha, ...packet } = overrides;
  const sources = [
    ...new Map(
      [...a.evidence.map((item) => item.source), ...a.lookup.holdingSources].map((s) => [
        s.sourceId,
        s,
      ]),
    ).values(),
  ];
  return {
    assignmentSha256: sha ?? physicalServicesAssignmentHash(a),
    packet: parseResearchPacket({
      packetVersion: 1,
      packetId: a.packetId,
      task: a.task,
      catalogRowId: a.task.catalogRowId,
      resolutionStatus: 'evidenced',
      proposedFacts: a.evidence.map((item) => item.fact),
      sources,
      supportingPassages: a.evidence.map(({ fact }) => ({
        factId: fact.factId,
        sourceId: fact.sourceId,
        passage: fact.supportingPassage,
      })),
      authoritiesSearched: a.lookup.searched,
      limitations: { toolLimitations: a.lookupLimitations, inputLimitations: [] },
      usage: { toolCalls: 0, elapsedMs: 0 },
      producedAt: a.producedAt,
      ...packet,
    }),
  };
}
const question = (fieldId: string, requestedDocuments: string[] = [], raisedAt = PRODUCED_AT) => ({
  questionId: `q-${fieldId}`,
  subjectId: fieldId,
  question: `What answers ${fieldId}?`,
  blocker: 'PB-027 could not answer it',
  requestedDocuments,
  raisedAt,
});

describe('PB-034 assignment and request', () => {
  it('builds a depth-1 tool-free request for the physical-services role with the assignment hash', () => {
    const a = assignment();
    const request = buildPhysicalServicesRequest(a, { maxElapsedMs: 1_000 });
    expect(request.role).toBe('physical-services-researcher');
    expect(request.delegationDepth).toBe(1);
    expect(request.toolAllowlist).toEqual([]);
    const task = JSON.parse(request.task) as { assignmentSha256: string; assignment: unknown };
    expect(task.assignmentSha256).toBe(physicalServicesAssignmentHash(a));
    expect(task.assignment).toEqual(a);
    expect(request.systemPrompt).toContain('absence of a source as the absence of a condition');
  });

  it('refuses a field outside PB-027 scope, a GIS field, and the wrong role', () => {
    expect(() => assignment({ fieldId: 'land_use.base_zoning_code' })).toThrow('PB-027');
    expect(() => assignment({ fieldId: 'physical.flood_zone' })).toThrow('PB-027');
    expect(() => assignment({ fieldId: 'services.transit' })).toThrow('PB-027');
    expect(() => assignment({ role: 'land-use-researcher' })).toThrow('physical-services role');
  });

  it('ties evidence, holding sources, documents, and the caveat to the outcome', () => {
    expect(() => assignment({ evidence: [] })).toThrow('at least one PB-027 evidence item');
    expect(() => assignment({ lookup: { outcome: 'not-found', searched: [] } })).toThrow(
      'carries no evidence',
    );
    expect(() =>
      assignment({
        evidence: [],
        lookup: { outcome: 'not-found', searched: [] },
        lookupLimitations: [NOT_FOUND_CAVEAT],
      }),
    ).toThrow('cite the search');
    expect(() =>
      assignment({
        evidence: [],
        lookup: {
          outcome: 'not-found',
          searched: [{ ...supportedLookup.searched[0]!, found: false }],
        },
      }),
    ).toThrow('not-found caveat');
    expect(() =>
      assignment({ evidence: [], lookup: { outcome: 'unavailable', searched: [] } }),
    ).toThrow('Holding sources');
    expect(() =>
      assignment({ evidence: [], lookup: { outcome: 'requires-document', searched: [] } }),
    ).toThrow('Requested documents');
    expect(() =>
      assignment({
        evidence: [
          {
            ...candidate('q', waterMap, 'quoted'),
            fact: {
              ...candidate('q', waterMap, 'quoted').fact,
              derivation: 'direct-source-quotation',
            },
          },
        ],
      }),
    ).toThrow('source-extracted');
  });
});

describe('PB-034 supported outcomes', () => {
  it('evidences the exact value of an agreeing candidate and rejects a restated one', () => {
    const a = assignment();
    const ok = validatePhysicalServicesResult(a, result(a, { value: 'Example Water District' }));
    expect(ok.packet.resolutionStatus).toBe('evidenced');
    expect(() =>
      validatePhysicalServicesResult(a, result(a, { value: 'Example Water District (EWD)' })),
    ).toThrow('exact value');
    expect(() =>
      validatePhysicalServicesResult(a, result(a, { value: 'example water district' })),
    ).toThrow('exact value');
  });

  it('keeps disagreeing candidates conflicting with both cited and never a winner', () => {
    const a = assignment({
      evidence: [
        candidate('a', waterMap, 'Example Water District'),
        candidate('b', regionalMap, 'Example Regional Water Agency'),
      ],
      lookup: { reason: 'supported by 2 sources' },
    });
    const conflicting = result(a, {
      resolutionStatus: 'conflicting',
      conflicts: [
        {
          conflictId: 'conflict-water',
          subjectId: 'services.water_provider',
          evidenceIds: ['evidence-a', 'evidence-b'],
          description: 'two maps name different providers',
          recordedAt: PRODUCED_AT,
        },
      ],
    });
    expect(validatePhysicalServicesResult(a, conflicting).packet.conflicts).toHaveLength(1);
    expect(() =>
      validatePhysicalServicesResult(a, result(a, { value: 'Example Water District' })),
    ).toThrow('no winner');
    const partial = {
      ...conflicting.packet.conflicts[0]!,
      evidenceIds: ['evidence-a', 'evidence-x'],
    };
    expect(() =>
      validatePhysicalServicesResult(
        a,
        result(a, { resolutionStatus: 'conflicting', conflicts: [partial] }),
      ),
    ).toThrow('exactly the competing');
    const redated = { ...conflicting.packet.conflicts[0]!, recordedAt: '2026-11-03' };
    expect(() =>
      validatePhysicalServicesResult(
        a,
        result(a, { resolutionStatus: 'conflicting', conflicts: [redated] }),
      ),
    ).toThrow('carry producedAt');
  });

  it("agrees by PB-027's rule: case-insensitive text, JSON content for lists, 1% for numbers", () => {
    expect(servicesValuesAgree('text', 'Example Water District', 'example water district')).toBe(
      true,
    );
    expect(servicesValuesAgree('list', '["a","b"]', '[ "a", "b" ]')).toBe(true);
    expect(servicesValuesAgree('list', '["a","b"]', '["b","a"]')).toBe(false);
    expect(servicesValuesAgree('number', '100', '100.5')).toBe(true);
    expect(servicesValuesAgree('number', '100', '110')).toBe(false);
    expect(distinctServicesValues('text', ['A', 'a', 'B'])).toEqual(['A', 'B']);
    // Two sources agreeing on the provider name, differently cased, are evidenced, not conflicting.
    const a = assignment({
      evidence: [
        candidate('a', waterMap, 'Example Water District'),
        candidate('b', regionalMap, 'EXAMPLE WATER DISTRICT'),
      ],
    });
    expect(
      validatePhysicalServicesResult(a, result(a, { value: 'EXAMPLE WATER DISTRICT' })).packet
        .resolutionStatus,
    ).toBe('evidenced');
    expect(() =>
      validatePhysicalServicesResult(a, result(a, { resolutionStatus: 'conflicting' })),
    ).toThrow();
  });

  it('keeps a list-kind value in its stored JSON form', () => {
    const stored = '["Fiber, up to 1 Gbps","Cable, up to 500 Mbps"]';
    const a = assignment({
      fieldId: 'services.telecom',
      evidence: [candidate('t', waterMap, stored)],
    });
    expect(validatePhysicalServicesResult(a, result(a, { value: stored })).packet.value).toBe(
      stored,
    );
    expect(() =>
      validatePhysicalServicesResult(a, result(a, { value: 'Fiber, up to 1 Gbps; Cable' })),
    ).toThrow('exact value');
  });
});

describe('PB-034 outcomes without evidence', () => {
  const notFoundLookup: Partial<PhysicalServicesLookup> = {
    outcome: 'not-found',
    reason: 'no gas main mapped within 500 ft',
    searched: [
      {
        name: `PB-027 site-services lookup (${ARTIFACT})`,
        authority: 'agency-database',
        query: 'services.gas: no gas main mapped within 500 ft',
        found: false,
      },
    ],
  };

  it('keeps not-found with the search cited, and rejects a claimed, dropped, or invented search', () => {
    const a = assignment({
      fieldId: 'services.gas',
      evidence: [],
      lookup: notFoundLookup,
      lookupLimitations: [NOT_FOUND_CAVEAT],
    });
    const ok = validatePhysicalServicesResult(a, result(a, { resolutionStatus: 'not-found' }));
    expect(ok.packet.authoritiesSearched).toEqual(a.lookup.searched);
    expect(ok.packet.limitations.toolLimitations).toContain(NOT_FOUND_CAVEAT);
    expect(() =>
      validatePhysicalServicesResult(
        a,
        result(a, { resolutionStatus: 'not-found', authoritiesSearched: [] }),
      ),
    ).toThrow('exactly the searches');
    expect(() =>
      validatePhysicalServicesResult(
        a,
        result(a, {
          resolutionStatus: 'not-found',
          authoritiesSearched: [
            ...a.lookup.searched,
            { name: 'A gas utility', authority: 'primary-document', query: 'gas', found: false },
          ],
        }),
      ),
    ).toThrow('exactly the searches');
    expect(() =>
      validatePhysicalServicesResult(
        a,
        result(a, {
          resolutionStatus: 'not-found',
          limitations: { toolLimitations: [], inputLimitations: [] },
        }),
      ),
    ).toThrow('limitation omitted');
  });

  it('never reports the absence of a source as the absence of a condition', () => {
    const a = assignment({
      fieldId: 'physical.wells_or_septic',
      evidence: [],
      lookup: { ...notFoundLookup, reason: 'no well or septic record in the fixture index' },
      lookupLimitations: [NOT_FOUND_CAVEAT],
    });
    for (const resolutionStatus of ['not-applicable', 'evidenced', 'unavailable'] as const) {
      expect(() =>
        validatePhysicalServicesResult(
          a,
          result(a, {
            resolutionStatus,
            ...(resolutionStatus === 'evidenced' ? { value: 'None' } : {}),
            ...(resolutionStatus === 'unavailable'
              ? { openQuestions: [question(a.task.catalogRowId!)] }
              : {}),
          }),
        ),
      ).toThrow();
    }
    // A "value" of no wells is an invented condition: there is no candidate to carry it.
    expect(() =>
      validatePhysicalServicesResult(
        a,
        result(a, {
          resolutionStatus: 'not-found',
          proposedFacts: [candidate('w', waterMap, '[]').fact],
          sources: [waterMap],
        }),
      ),
    ).toThrow('add none');
  });

  it('keeps unavailable with the holding source cited and an open question', () => {
    const portal: SourceRecord = {
      sourceId: 'source-geology-portal',
      citation:
        'PB-027 site-services lookup through fixture-services v1: fixture state geology portal offline',
      publisher: 'fixture-services',
      authority: 'agency-database',
      retrievedOn: '2026-10-27',
    };
    const a = assignment({
      fieldId: 'physical.geotechnical',
      evidence: [],
      lookup: {
        outcome: 'unavailable',
        reason: 'fixture state geology portal offline',
        searched: [
          {
            name: portal.citation,
            authority: 'agency-database',
            query: 'physical.geotechnical',
            found: false,
          },
        ],
        holdingSources: [portal],
      },
    });
    const ok = validatePhysicalServicesResult(
      a,
      result(a, {
        resolutionStatus: 'unavailable',
        openQuestions: [question('physical.geotechnical')],
        limitations: { toolLimitations: a.lookupLimitations, inputLimitations: ['portal offline'] },
      }),
    );
    expect(ok.packet.sources).toEqual([portal]);
    expect(() =>
      validatePhysicalServicesResult(
        a,
        result(a, {
          resolutionStatus: 'unavailable',
          sources: [],
          openQuestions: [question('physical.geotechnical')],
          limitations: {
            toolLimitations: a.lookupLimitations,
            inputLimitations: ['portal offline'],
          },
        }),
      ),
    ).toThrow('holding sources');
    expect(() =>
      validatePhysicalServicesResult(a, result(a, { resolutionStatus: 'unavailable' })),
    ).toThrow('open question');
    expect(() =>
      validatePhysicalServicesResult(
        a,
        result(a, {
          resolutionStatus: 'not-found',
          limitations: { toolLimitations: a.lookupLimitations, inputLimitations: [] },
        }),
      ),
    ).toThrow('stays unavailable');
  });

  it('keeps a capacity field requires-document naming exactly the requested document', () => {
    const documents = ['will-serve letter or capacity study from the provider'];
    const a = assignment({
      fieldId: 'services.water_capacity',
      evidence: [],
      lookup: {
        outcome: 'requires-document',
        reason:
          'a service-area-map shows availability only; capacity needs a will-serve letter or capacity study',
        requestedDocuments: documents,
        searched: [],
      },
    });
    const ok = validatePhysicalServicesResult(
      a,
      result(a, {
        resolutionStatus: 'requires-document',
        openQuestions: [question('services.water_capacity', documents)],
      }),
    );
    expect(ok.packet.openQuestions[0]!.requestedDocuments).toEqual(documents);
    expect(() =>
      validatePhysicalServicesResult(
        a,
        result(a, {
          resolutionStatus: 'requires-document',
          openQuestions: [question('services.water_capacity', [])],
        }),
      ),
    ).toThrow('exactly the documents');
    expect(() =>
      validatePhysicalServicesResult(
        a,
        result(a, {
          resolutionStatus: 'requires-document',
          openQuestions: [question('services.water_capacity', [...documents, 'utility bill'])],
        }),
      ),
    ).toThrow('exactly the documents');
    // The map's capacity claim never becomes a value: there is no candidate.
    expect(() =>
      validatePhysicalServicesResult(a, result(a, { value: 'Adequate capacity' })),
    ).toThrow();
    expect(() =>
      validatePhysicalServicesResult(
        a,
        result(a, {
          resolutionStatus: 'requires-document',
          openQuestions: [question('services.water_capacity', documents, '2026-11-03')],
        }),
      ),
    ).toThrow('carry producedAt');
  });
});

describe('PB-034 identity and invention checks', () => {
  it('rejects a result copied from another assignment and invented usage', () => {
    const a = assignment();
    expect(() =>
      validatePhysicalServicesResult(
        a,
        result(a, { value: 'Example Water District', sha: 'b'.repeat(64) }),
      ),
    ).toThrow('hash mismatch');
    expect(() =>
      validatePhysicalServicesResult(
        a,
        result(a, { value: 'Example Water District', usage: { toolCalls: 1, elapsedMs: 5 } }),
      ),
    ).toThrow('invent usage');
  });

  it('rejects an invented source, a changed source date, an invented fact, and summary metadata', () => {
    const a = assignment();
    const good = result(a, { value: 'Example Water District' });
    expect(() =>
      validatePhysicalServicesResult(
        a,
        result(a, {
          value: 'Example Water District',
          sources: [...good.packet.sources, regionalMap],
        }),
      ),
    ).toThrow('exactly the supplied');
    expect(() =>
      validatePhysicalServicesResult(
        a,
        result(a, {
          value: 'Example Water District',
          sources: [{ ...waterMap, retrievedOn: '2026-11-02' }],
        }),
      ),
    ).toThrow('exactly the supplied');
    expect(() =>
      validatePhysicalServicesResult(
        a,
        result(a, {
          value: 'Example Water District',
          proposedFacts: [...good.packet.proposedFacts, candidate('z', waterMap, 'Zed Water').fact],
        }),
      ),
    ).toThrow('add none');
    expect(() =>
      validatePhysicalServicesResult(
        a,
        result(a, { value: 'Example Water District', asOf: '2026-01-01' }),
      ),
    ).toThrow('invented packet summaries');
    expect(() =>
      validatePhysicalServicesResult(
        a,
        result(a, {
          value: 'Example Water District',
          openQuestions: [question('services.sewer_provider')],
        }),
      ),
    ).toThrow('within the assigned field');
  });
});
