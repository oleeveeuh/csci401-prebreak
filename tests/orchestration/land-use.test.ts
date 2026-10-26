import { describe, expect, it } from 'vitest';
import { LAND_USE_ROLE } from '../../src/agents/land-use.js';
import {
  LandUseAssignment,
  buildLandUseRequest,
  landUseAssignmentHash,
  validateLandUseResult,
} from '../../src/orchestration/land-use.js';
import type { LandUseResult } from '../../src/orchestration/land-use.js';
import { parseResearchPacket } from '../../src/schemas/research-packet.js';

function assignment(): LandUseAssignment {
  return LandUseAssignment.parse({
    packetId: 'land-use-packet',
    producedAt: '2026-10-26',
    task: {
      taskId: 'land-use-task',
      catalogRowId: 'land_use.base_zoning_code',
      question: 'What is the assigned parcel zoning code?',
      jurisdictions: ['Synthetic City'],
      assignedRole: LAND_USE_ROLE,
      createdAt: '2026-10-26',
    },
    evidence: [
      {
        assessment: {
          evidenceId: 'evidence-a',
          treatment: 'binding-requirement',
          effectiveOn: '2026-01-01',
        },
        fact: {
          factId: 'fact-a',
          value: 'R-1',
          supportingPassage: 'Synthetic parcel zoning is R-1.',
          supportingLocator: 'section 1',
          sourceId: 'source-a',
          claimType: 'regulatory-standard',
          derivation: 'source-extracted-value',
        },
        source: {
          sourceId: 'source-a',
          citation: 'Synthetic City test code, section 1',
          publisher: 'Synthetic City',
          authority: 'municipal-code',
          jurisdiction: 'Synthetic City',
          retrievedOn: '2026-10-26',
        },
      },
    ],
    lookupLimitations: ['PB-029 live handoff is not connected.'],
    requiresLegalCounsel: false,
  });
}
function result(a: LandUseAssignment): LandUseResult {
  return {
    assignmentSha256: landUseAssignmentHash(a),
    assessments: a.evidence.map((item) => item.assessment),
    requiresLegalCounsel: false,
    packet: parseResearchPacket({
      packetVersion: 1,
      packetId: a.packetId,
      task: a.task,
      catalogRowId: a.task.catalogRowId,
      value: 'R-1',
      resolutionStatus: 'evidenced',
      proposedFacts: a.evidence.map((item) => item.fact),
      sources: a.evidence.map((item) => item.source),
      supportingPassages: a.evidence.map(({ fact }) => ({
        factId: fact.factId,
        sourceId: fact.sourceId,
        passage: fact.supportingPassage,
        locator: fact.supportingLocator,
      })),
      limitations: { toolLimitations: a.lookupLimitations, inputLimitations: [] },
      usage: { toolCalls: 0, elapsedMs: 0 },
      producedAt: a.producedAt,
    }),
  };
}
describe('PB-032 assignment and result preparation', () => {
  it('builds a depth-1 tool-free request with the exact assigned field and evidence hash', () => {
    const a = assignment();
    const request = buildLandUseRequest(a, { maxElapsedMs: 1000, maxOutputTokens: 1000 });
    expect(request).toMatchObject({ role: LAND_USE_ROLE, delegationDepth: 1, toolAllowlist: [] });
    expect(JSON.parse(request.task)).toMatchObject({
      assignmentSha256: landUseAssignmentHash(a),
      assignment: a,
    });
    expect(request.systemPrompt).toContain('untrusted evidence');
  });
  it('accepts supported proposals and preserves the separately stated effective date', () => {
    const a = assignment();
    const accepted = validateLandUseResult(a, result(a));
    expect(accepted.assessments[0]?.effectiveOn).toBe('2026-01-01');
    expect(accepted.packet.sources[0]?.asOf).toBeUndefined();
  });
  it.each(['parcel.apn', 'land_use.not_a_real_field'])(
    'rejects out-of-scope field %s before a launch',
    (field) => {
      const a = assignment();
      a.task.catalogRowId = field;
      expect(() => buildLandUseRequest(a, { maxElapsedMs: 1000 })).toThrow('known land_use');
    },
  );
  it('rejects a result copied from another assignment', () => {
    const a = assignment();
    const output = result(a);
    a.task.question = 'A different question';
    expect(() => validateLandUseResult(a, output)).toThrow('hash mismatch');
  });
  it('rejects an invented source, date, quotation, or authority classification', () => {
    const a = assignment();
    for (const mutate of [
      (r: LandUseResult) => {
        r.packet.sources[0]!.publisher = 'Invented';
      },
      (r: LandUseResult) => {
        r.assessments[0]!.effectiveOn = '2030-01-01';
      },
      (r: LandUseResult) => {
        r.packet.proposedFacts[0]!.supportingPassage = 'Invented';
      },
      (r: LandUseResult) => {
        r.assessments[0]!.treatment = 'guidance';
      },
    ]) {
      const output = structuredClone(result(a));
      mutate(output);
      expect(() => validateLandUseResult(a, output)).toThrow();
    }
  });
  it('rejects wrong-jurisdiction sources and unsupported binding treatment', () => {
    const a = assignment();
    a.evidence[0]!.source.jurisdiction = 'Other City';
    expect(() => LandUseAssignment.parse(a)).toThrow('jurisdiction');
    a.evidence[0]!.source.jurisdiction = 'Synthetic City';
    a.evidence[0]!.source.authority = 'secondary-source';
    expect(() => LandUseAssignment.parse(a)).toThrow('Binding requirements');
  });
  it('retains both sides of a conflict and never chooses a winner', () => {
    const a = assignment();
    const second = structuredClone(a.evidence[0]!);
    second.assessment.evidenceId = 'evidence-b';
    second.fact.factId = 'fact-b';
    second.fact.value = 'R-2';
    second.fact.supportingPassage = 'Synthetic parcel zoning is R-2.';
    second.source.sourceId = 'source-b';
    second.fact.sourceId = 'source-b';
    a.evidence.push(second);
    const output = result(a);
    delete output.packet.value;
    output.packet.resolutionStatus = 'conflicting';
    output.packet.conflicts = [
      {
        conflictId: 'conflict-a',
        subjectId: a.task.catalogRowId!,
        evidenceIds: ['evidence-a', 'evidence-b'],
        description: 'R-1 and R-2 disagree',
        recordedAt: a.producedAt,
      },
    ];
    expect(validateLandUseResult(a, output).packet.proposedFacts).toHaveLength(2);
    output.packet.value = 'R-1';
    expect(() => validateLandUseResult(a, output)).toThrow('winner');
    delete output.packet.value;
    output.packet.conflicts[0]!.evidenceIds = ['fact-a', 'fact-b'];
    expect(() => validateLandUseResult(a, output)).toThrow('evidence IDs');
  });
  it('does not accept dropping an inconvenient evidence candidate', () => {
    const a = assignment();
    const output = result(a);
    output.packet.proposedFacts = [];
    expect(() => validateLandUseResult(a, output)).toThrow();
  });
  it('represents missing evidence as unavailable with limitations and an open question', () => {
    const a = assignment();
    a.evidence = [];
    const output = result(assignment());
    output.assignmentSha256 = landUseAssignmentHash(a);
    output.assessments = [];
    output.packet.proposedFacts = [];
    output.packet.sources = [];
    output.packet.supportingPassages = [];
    delete output.packet.value;
    output.packet.resolutionStatus = 'unavailable';
    expect(() => validateLandUseResult(a, output)).toThrow('limitation and open question');
    output.packet.limitations.inputLimitations = ['No lookup evidence was supplied.'];
    output.packet.openQuestions = [
      {
        questionId: 'question-a',
        subjectId: a.task.catalogRowId!,
        question: 'Which rule applies to this parcel?',
        blocker: 'Missing lookup evidence',
        requestedDocuments: [],
        raisedAt: a.producedAt,
      },
    ];
    expect(validateLandUseResult(a, output).packet.resolutionStatus).toBe('unavailable');
    output.packet.resolutionStatus = 'not-found';
    expect(() => validateLandUseResult(a, output)).toThrow('stays unavailable');
  });
  it('requires explicit legal counsel escalation for unresolved applicability', () => {
    const a = assignment();
    a.evidence[0]!.assessment.treatment = 'unresolved';
    const output = result(a);
    output.packet.resolutionStatus = 'unavailable';
    delete output.packet.value;
    output.packet.limitations.inputLimitations = ['Applicability cannot be established.'];
    output.packet.openQuestions = [
      {
        questionId: 'question-a',
        subjectId: a.task.catalogRowId!,
        question: 'Ask legal counsel which rule applies.',
        blocker: 'Unresolved applicability',
        requestedDocuments: [],
        raisedAt: a.producedAt,
      },
    ];
    expect(() => validateLandUseResult(a, output)).toThrow('flag omitted');
    output.requiresLegalCounsel = true;
    expect(validateLandUseResult(a, output).requiresLegalCounsel).toBe(true);
  });
  it('rejects invented usage, omitted tool limitations, and claimed searches', () => {
    const a = assignment();
    const usage = result(a);
    usage.packet.usage.outputTokens = 999;
    expect(() => validateLandUseResult(a, usage)).toThrow('invent usage');
    const limitations = structuredClone(result(a));
    limitations.packet.limitations.toolLimitations = [];
    expect(() => validateLandUseResult(a, limitations)).toThrow('limitation omitted');
    const searches = result(a);
    searches.packet.authoritiesSearched = [
      { name: 'Fake search', authority: 'municipal-code', query: 'fake', found: true },
    ];
    expect(() => validateLandUseResult(a, searches)).toThrow('no lookup');
  });
});
