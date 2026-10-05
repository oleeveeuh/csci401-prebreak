import { describe, expect, it } from 'vitest';
import {
  FINDING_STATUSES,
  ResolutionStatus,
  parseResearchPacket,
  type ResearchPacket,
} from '../../src/schemas/index.js';

/** A minimal valid "evidenced" packet. */
export function validEvidencedPacket(): ResearchPacket {
  return {
    packetVersion: 1,
    packetId: 'packet-1',
    task: {
      taskId: 'task-1',
      catalogRowId: 'row-1',
      question: 'What is the minimum front setback?',
      jurisdictions: ['US-CA-Springfield'],
      assignedRole: 'zoning-scout',
      createdAt: '2026-09-27T12:00:00Z',
    },
    catalogRowId: 'row-1',
    value: '20 feet',
    resolutionStatus: 'evidenced',
    proposedFacts: [
      {
        factId: 'fact-1',
        value: '20 feet',
        normalizedValue: { numeric: 20, unit: 'feet' },
        supportingPassage: 'Front yards shall be not less than twenty feet.',
        sourceId: 'source-1',
        claimType: 'regulatory-standard',
        derivation: 'direct-source-quotation',
      },
    ],
    sources: [
      {
        sourceId: 'source-1',
        citation: 'Springfield Municipal Code 17.20.040',
        publisher: 'City of Springfield',
        url: 'https://example.invalid/code/17.20.040',
        authority: 'municipal-code',
        jurisdiction: 'US-CA-Springfield',
        retrievedOn: '2026-09-27',
        asOf: '2026-01-01',
      },
    ],
    supportingPassages: [
      {
        factId: 'fact-1',
        sourceId: 'source-1',
        passage: 'Front yards shall be not less than twenty feet.',
        locator: '§17.20.040(A)',
      },
    ],
    conflicts: [],
    authoritiesSearched: [
      {
        name: 'Springfield Municipal Code',
        authority: 'municipal-code',
        jurisdiction: 'US-CA-Springfield',
        query: 'minimum front setback R-1',
        found: true,
      },
    ],
    openQuestions: [],
    limitations: { toolLimitations: [], inputLimitations: [] },
    derivation: 'direct-source-quotation',
    claimType: 'regulatory-standard',
    retrievedOn: '2026-09-27',
    asOf: '2026-01-01',
    jurisdiction: 'US-CA-Springfield',
    authority: 'municipal-code',
    usage: { toolCalls: 3, elapsedMs: 45_000 },
    producedAt: '2026-09-27T12:30:00Z',
  };
}

describe('ResolutionStatus', () => {
  it('is the catalog finding statuses plus internal not-researched', () => {
    expect([...ResolutionStatus.options]).toEqual([...FINDING_STATUSES, 'not-researched']);
  });

  it('rejects the pre-catalog status names', () => {
    for (const status of ['supported', 'requires-customer-document']) {
      expect(() =>
        parseResearchPacket({ ...validEvidencedPacket(), resolutionStatus: status }),
      ).toThrow();
    }
  });

  it('rejects an unknown status', () => {
    expect(() =>
      parseResearchPacket({ ...validEvidencedPacket(), resolutionStatus: 'probably-fine' }),
    ).toThrow();
  });
});

describe('ResearchPacket validation', () => {
  it('accepts a valid evidenced packet', () => {
    expect(parseResearchPacket(validEvidencedPacket()).packetId).toBe('packet-1');
  });

  it('accepts a not-researched placeholder packet', () => {
    const packet = {
      ...validEvidencedPacket(),
      value: undefined,
      resolutionStatus: 'not-researched' as const,
      proposedFacts: [],
      sources: [],
      supportingPassages: [],
      derivation: undefined,
      claimType: undefined,
    };
    expect(parseResearchPacket(packet).resolutionStatus).toBe('not-researched');
  });

  it('rejects evidenced without a value', () => {
    const packet = { ...validEvidencedPacket(), value: undefined };
    expect(() => parseResearchPacket(packet)).toThrow(/requires a value/);
  });

  it('rejects evidenced without sources', () => {
    const packet = { ...validEvidencedPacket(), sources: [] };
    expect(() => parseResearchPacket(packet)).toThrow(/requires at least one source/);
  });

  it('rejects evidenced without proposed facts', () => {
    const packet = { ...validEvidencedPacket(), proposedFacts: [], supportingPassages: [] };
    expect(() => parseResearchPacket(packet)).toThrow(/at least one proposed fact/);
  });

  it('rejects conflicting without conflict records', () => {
    const packet = { ...validEvidencedPacket(), resolutionStatus: 'conflicting' as const };
    expect(() => parseResearchPacket(packet)).toThrow(/at least one conflict record/);
  });

  it('rejects not-found carrying a value', () => {
    const packet = {
      ...validEvidencedPacket(),
      resolutionStatus: 'not-found' as const,
      proposedFacts: [],
      sources: [],
      supportingPassages: [],
    };
    expect(() => parseResearchPacket(packet)).toThrow(/must not carry a value/);
  });

  it('rejects not-applicable carrying a value', () => {
    const packet = {
      ...validEvidencedPacket(),
      resolutionStatus: 'not-applicable' as const,
      proposedFacts: [],
      sources: [],
      supportingPassages: [],
    };
    expect(() => parseResearchPacket(packet)).toThrow(/must not carry a value/);
  });

  it('rejects derived without a value', () => {
    const packet = {
      ...validEvidencedPacket(),
      resolutionStatus: 'derived' as const,
      value: undefined,
    };
    expect(() => parseResearchPacket(packet)).toThrow(/"derived" requires a value/);
  });

  it('rejects requires-document without open questions', () => {
    const packet = {
      ...validEvidencedPacket(),
      resolutionStatus: 'requires-document' as const,
      proposedFacts: [],
      sources: [],
      supportingPassages: [],
      value: undefined,
    };
    expect(() => parseResearchPacket(packet)).toThrow(/at least one open question/);
  });

  it('rejects not-researched carrying proposed facts', () => {
    const packet = { ...validEvidencedPacket(), resolutionStatus: 'not-researched' as const };
    expect(() => parseResearchPacket(packet)).toThrow(/must not carry proposed facts/);
  });

  it('rejects a passage referencing an unknown fact', () => {
    const packet = validEvidencedPacket();
    packet.supportingPassages[0] = { ...packet.supportingPassages[0]!, factId: 'ghost-fact' };
    expect(() => parseResearchPacket(packet)).toThrow(/unknown fact ghost-fact/);
  });

  it('rejects a fact citing an unknown source', () => {
    const packet = validEvidencedPacket();
    packet.proposedFacts[0] = { ...packet.proposedFacts[0]!, sourceId: 'ghost-source' };
    expect(() => parseResearchPacket(packet)).toThrow(/unknown source ghost-source/);
  });

  it('rejects a conflict that repeats an evidence id', () => {
    const packet = validEvidencedPacket();
    packet.resolutionStatus = 'conflicting';
    packet.conflicts = [
      {
        conflictId: 'conflict-1',
        subjectId: 'row-1',
        evidenceIds: ['fact-1', 'fact-1'],
        description: 'Two facts disagree.',
        recordedAt: '2026-09-27T12:00:00Z',
      },
    ];
    expect(() => parseResearchPacket(packet)).toThrow(/repeats an evidence id/);
  });
});
