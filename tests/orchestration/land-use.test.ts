import { describe, expect, it } from 'vitest';
import { LAND_USE_ROLE } from '../../src/agents/land-use.js';
import {
  LandUseAssignment,
  buildLandUseRequest,
  isValueCandidate,
  landUseAssignmentHash,
  normalizeValue,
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
function result(a: LandUseAssignment, overrides: { value?: string } = {}): LandUseResult {
  return {
    assignmentSha256: landUseAssignmentHash(a),
    assessments: a.evidence.map((item) => item.assessment),
    requiresLegalCounsel: false,
    packet: parseResearchPacket({
      packetVersion: 1,
      packetId: a.packetId,
      task: a.task,
      catalogRowId: a.task.catalogRowId,
      value: overrides.value ?? 'R-1',
      resolutionStatus: 'evidenced',
      proposedFacts: a.evidence.map((item) => item.fact),
      sources: [...new Map(a.evidence.map((item) => [item.source.sourceId, item.source])).values()],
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
/** A quoted provision (derivation direct-source-quotation): evidence, never a value. */
function passage(
  id: string,
  text: string,
  locator: string,
  sourceId = 'source-a',
): LandUseAssignment['evidence'][number] {
  return {
    assessment: { evidenceId: `evidence-${id}`, treatment: 'binding-requirement' },
    fact: {
      factId: `fact-${id}`,
      value: text,
      supportingPassage: text,
      supportingLocator: locator,
      sourceId,
      claimType: 'regulatory-standard',
      derivation: 'direct-source-quotation',
    },
    source: {
      sourceId,
      // One source ID must always carry the same metadata.
      citation:
        sourceId === 'source-a'
          ? 'Synthetic City test code, section 1'
          : `Synthetic City test code (${sourceId})`,
      publisher: 'Synthetic City',
      authority: 'municipal-code',
      jurisdiction: 'Synthetic City',
      retrievedOn: '2026-10-26',
    },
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
    // A quoted passage beside the two candidates is not a third side.
    a.evidence.push(passage('p', 'Zoning districts are listed in Table 1.', 'Sec. 3'));
    const withPassage = result(a);
    delete withPassage.packet.value;
    withPassage.packet.resolutionStatus = 'conflicting';
    withPassage.packet.conflicts = [
      {
        conflictId: 'conflict-a',
        subjectId: a.task.catalogRowId!,
        evidenceIds: ['evidence-a', 'evidence-b'],
        description: 'R-1 and R-2 disagree',
        recordedAt: a.producedAt,
      },
    ];
    expect(validateLandUseResult(a, withPassage).packet.supportingPassages).toHaveLength(3);
    withPassage.packet.conflicts[0]!.evidenceIds = ['evidence-a', 'evidence-b', 'evidence-p'];
    expect(() => validateLandUseResult(a, withPassage)).toThrow('evidence IDs');
  });
  it('keeps complementary quoted passages verbatim without treating them as competing values', () => {
    const a = assignment();
    a.evidence.push(
      passage('p1', 'Single-family dwellings are permitted in R-1.', 'Sec. 2.A'),
      passage('p2', 'Accessory dwelling units are permitted in R-1.', 'Sec. 2.B'),
    );
    expect(a.evidence.map((item) => isValueCandidate(item.fact))).toEqual([true, false, false]);
    const output = result(a);
    const accepted = validateLandUseResult(a, output);
    expect(accepted.packet.resolutionStatus).toBe('evidenced');
    expect(accepted.packet.value).toBe('R-1');
    expect(accepted.packet.conflicts).toEqual([]);
    expect(accepted.packet.supportingPassages.map((p) => [p.passage, p.locator])).toEqual([
      ['Synthetic parcel zoning is R-1.', 'section 1'],
      ['Single-family dwellings are permitted in R-1.', 'Sec. 2.A'],
      ['Accessory dwelling units are permitted in R-1.', 'Sec. 2.B'],
    ]);
    // A passage may not be promoted to the value, and passages never conflict.
    output.packet.value = 'Single-family dwellings are permitted in R-1.';
    expect(() => validateLandUseResult(a, output)).toThrow('agreeing supplied candidate');
    output.packet.value = 'R-1';
    output.packet.conflicts = [
      {
        conflictId: 'conflict-p',
        subjectId: a.task.catalogRowId!,
        evidenceIds: ['evidence-p1', 'evidence-p2'],
        description: 'Two provisions',
        recordedAt: a.producedAt,
      },
    ];
    expect(() => validateLandUseResult(a, output)).toThrow('quoted passages');
  });
  it('keeps passages alone unavailable, with every holding source cited and no value', () => {
    const a = assignment();
    a.evidence = [
      passage('p1', 'Single-family dwellings are permitted in R-1.', 'Sec. 2.A'),
      passage('p2', 'Minimum lot area is 6,000 square feet.', 'Sec. 2.C', 'source-b'),
    ];
    const output = result(a);
    delete output.packet.value;
    output.packet.resolutionStatus = 'unavailable';
    expect(() => validateLandUseResult(a, output)).toThrow('limitation and open question');
    output.packet.limitations.inputLimitations = [
      'The quoted provisions are evidence; no conclusion value was supplied.',
    ];
    output.packet.openQuestions = [
      {
        questionId: 'question-p',
        subjectId: a.task.catalogRowId!,
        question: 'Which zoning code follows from the quoted provisions?',
        blocker: 'No value candidate supplied',
        requestedDocuments: [],
        raisedAt: a.producedAt,
      },
    ];
    const accepted = validateLandUseResult(a, output);
    expect(accepted.packet.resolutionStatus).toBe('unavailable');
    expect(accepted.packet.sources.map((s) => s.sourceId)).toEqual(['source-a', 'source-b']);
    expect(accepted.packet.supportingPassages).toHaveLength(2);
    output.packet.resolutionStatus = 'evidenced';
    output.packet.value = 'Single-family dwellings are permitted in R-1.';
    expect(() => validateLandUseResult(a, output)).toThrow('stays unavailable');
  });
  it('compares candidate values after trimming and whitespace collapse', () => {
    expect(normalizeValue('  Exclusive\n  Agricultural ')).toBe('Exclusive Agricultural');
    const a = assignment();
    a.evidence[0]!.fact.value = 'Exclusive Agricultural';
    const second = structuredClone(a.evidence[0]!);
    second.assessment.evidenceId = 'evidence-b';
    second.fact.factId = 'fact-b';
    second.fact.value = 'Exclusive\n  Agricultural';
    second.source.sourceId = 'source-b';
    second.fact.sourceId = 'source-b';
    a.evidence.push(second);
    const output = result(a);
    output.packet.value = 'Exclusive Agricultural';
    expect(validateLandUseResult(a, output).packet.resolutionStatus).toBe('evidenced');
    output.packet.value = 'Exclusive\n  Agricultural';
    expect(validateLandUseResult(a, output).packet.value).toBe('Exclusive\n  Agricultural');
    output.packet.value = 'Exclusive  Agricultural';
    expect(() => validateLandUseResult(a, output)).toThrow('agreeing supplied candidate');
  });
  it('does not accept dropping an inconvenient evidence candidate', () => {
    const a = assignment();
    const output = result(a);
    output.packet.proposedFacts = [];
    expect(() => validateLandUseResult(a, output)).toThrow();
  });
  it('accepts one reading drawn from complementary binding passages when it sits inside a cited passage', () => {
    const a = assignment();
    a.evidence = [
      passage('p1', 'Single-family dwellings are permitted in R-1.', 'Sec. 2.A'),
      passage('p2', 'Accessory dwelling units are permitted in R-1.', 'Sec. 2.B'),
    ];
    const output = result(a, { value: 'permitted' });
    output.conclusion = {
      reading: { value: 'permitted', basisEvidenceIds: ['evidence-p1', 'evidence-p2'] },
      competing: [],
    };
    const accepted = validateLandUseResult(a, output);
    expect(accepted.packet.resolutionStatus).toBe('evidenced');
    expect(accepted.packet.value).toBe('permitted');
    expect(accepted.requiresLegalCounsel).toBe(false);
    // The reading must be verbatim, must cite real passages, and must not coexist with a candidate.
    const invented = structuredClone(output);
    invented.packet.value = 'forbidden';
    invented.conclusion!.reading!.value = 'forbidden';
    expect(() => validateLandUseResult(a, invented)).toThrow('sit verbatim');
    const stray = structuredClone(output);
    stray.conclusion!.reading!.basisEvidenceIds = ['evidence-nope'];
    expect(() => validateLandUseResult(a, stray)).toThrow('supplied passages');
    const mismatch = structuredClone(output);
    mismatch.packet.value = 'Single-family dwellings are permitted in R-1.';
    expect(() => validateLandUseResult(a, mismatch)).toThrow('exact value');
    const withCandidate = assignment();
    withCandidate.evidence.push(a.evidence[0]!);
    const mixed = result(withCandidate, { value: 'R-1' });
    mixed.conclusion = output.conclusion;
    expect(() => validateLandUseResult(withCandidate, mixed)).toThrow('value candidates govern');
  });
  it('keeps competing readings from binding passages as conflicting with both candidates', () => {
    const a = assignment();
    a.evidence = [
      passage('old', 'No main building shall exceed thirty (30) feet in height.', 'Former Sec. 4'),
      passage('new', 'No main building shall exceed thirty-five (35) feet in height.', 'Sec. 4'),
    ];
    a.evidence[0]!.assessment.effectiveOn = '2020-01-01';
    a.evidence[1]!.assessment.effectiveOn = '2024-03-01';
    const output = result(a);
    delete output.packet.value;
    output.packet.resolutionStatus = 'conflicting';
    output.conclusion = {
      competing: [
        { value: 'thirty (30) feet', basisEvidenceIds: ['evidence-old'] },
        { value: 'thirty-five (35) feet', basisEvidenceIds: ['evidence-new'] },
      ],
    };
    output.packet.conflicts = [
      {
        conflictId: 'conflict-height',
        subjectId: a.task.catalogRowId!,
        evidenceIds: ['evidence-old', 'evidence-new'],
        description: 'Two editions state different height limits',
        recordedAt: a.producedAt,
      },
    ];
    expect(validateLandUseResult(a, output).packet.resolutionStatus).toBe('conflicting');
    const winner = structuredClone(output);
    winner.packet.value = 'thirty-five (35) feet';
    expect(() => validateLandUseResult(a, winner)).toThrow('winner');
    const partial = structuredClone(output);
    partial.packet.conflicts[0]!.evidenceIds = ['evidence-old', 'evidence-a'];
    expect(() => validateLandUseResult(a, partial)).toThrow('competing readings');
  });
  it('leaves a guidance-only reading unavailable and requires legal counsel', () => {
    const a = assignment();
    const memo = passage(
      'memo',
      'Agencies should not apply design review to lot splits.',
      'Memo p. 3',
    );
    memo.assessment.treatment = 'guidance';
    memo.source.authority = 'standard-of-practice';
    a.evidence = [memo];
    const concluded = result(a, { value: 'should not apply design review' });
    concluded.conclusion = {
      reading: { value: 'should not apply design review', basisEvidenceIds: ['evidence-memo'] },
      competing: [],
    };
    expect(() => validateLandUseResult(a, concluded)).toThrow('binding passage');
    const output = result(a);
    delete output.packet.value;
    output.packet.resolutionStatus = 'unavailable';
    output.packet.limitations.inputLimitations = ['Only agency guidance was supplied.'];
    output.packet.openQuestions = [
      {
        questionId: 'q-counsel',
        subjectId: a.task.catalogRowId!,
        question: 'Ask legal counsel whether the guidance binds this parcel.',
        blocker: 'No binding provision supplied',
        requestedDocuments: [],
        raisedAt: a.producedAt,
      },
    ];
    expect(() => validateLandUseResult(a, output)).toThrow('flag omitted');
    output.requiresLegalCounsel = true;
    expect(validateLandUseResult(a, output).requiresLegalCounsel).toBe(true);
  });
  it('refuses an assignment with no evidence so the field stays in remainingFieldIds', () => {
    const a = assignment();
    const output = result(a);
    a.evidence = [];
    expect(() => buildLandUseRequest(a, { maxElapsedMs: 1000 })).toThrow('no evidence');
    expect(() => validateLandUseResult(a, output)).toThrow('no evidence');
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
