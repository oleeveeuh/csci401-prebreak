/**
 * PB-035 contract tests: the assignment and result schemas, the deterministic
 * identities, and every provenance rule validateDocumentResearchResult
 * enforces. Pure unit tests — no filesystem, no model, no harness.
 */
import { describe, expect, it } from 'vitest';
import {
  DocumentResearchAssignment,
  DocumentResearchResult,
  DocumentResearchValidationError,
  documentRef,
  documentResearchPacketId,
  documentResearchTaskId,
  documentSourceId,
  parseDocumentResearchResult,
  validateDocumentResearchResult,
  type DocumentResearchSupport,
} from '../../src/schemas/document-research.js';
import { documentResearchTask } from '../../src/orchestration/document-research.js';
import type { ProposedFact, SourceRecord } from '../../src/schemas/evidence.js';
import type { ResearchPacket, ResearchTask } from '../../src/schemas/research-packet.js';

const AT = '2026-10-25T00:00:00.000Z';
const RETRIEVED_ON = '2026-10-25';
const TASK_ID = 'pb035-schema-task';
const FIELD = 'parcel.apn';
const SHA = 'a'.repeat(64);

const assignment = DocumentResearchAssignment.parse({
  formatVersion: 'document-research-assignment-1',
  taskId: TASK_ID,
  fieldIds: [FIELD],
  documents: [
    {
      documentId: 'doc-deed',
      displayName: 'Deed scan',
      originalPath: 'deed.pdf',
      normalizedPath: 'deed.pdf',
      format: 'pdf',
      sizeBytes: 12,
      sha256: SHA,
    },
  ],
  artifacts: {
    dispatchPath: `research/document-work/dispatch-${'b'.repeat(64)}.json`,
    extractionPath: `research/extractions/extraction-${'c'.repeat(64)}.json`,
    ocrPath: null,
  },
  jurisdictions: ['City of Example'],
  retrievedOn: RETRIEVED_ON,
  createdAt: AT,
});

const DEED_LINE = 'The APN is 0123-456-789 per the recorded deed.';
const RECORDER_LINE = 'Recorder note: the APN was renumbered to 987-654-321.';

function support(overrides: Partial<DocumentResearchSupport> = {}): DocumentResearchSupport {
  return {
    assignment,
    tasks: new Map([[FIELD, documentResearchTask(assignment, FIELD)]]),
    sources: new Map([['doc-deed', documentSourceRecordFor(assignment.documents[0]!)]]),
    locators: new Map([
      [
        'doc-deed',
        new Map([
          ['line:1', { text: DEED_LINE, lowConfidence: false }],
          ['line:2', { text: RECORDER_LINE, lowConfidence: false }],
          ['ocr-page:1', { text: DEED_LINE, lowConfidence: true }],
        ]),
      ],
    ]),
    ...overrides,
  };
}

function documentSourceRecordFor(document: { documentId: string; sha256: string }): SourceRecord {
  return {
    sourceId: documentSourceId(TASK_ID, document.documentId),
    citation: documentRef(document),
    publisher: 'Stakeholder supplied document',
    authority: 'primary-document',
    retrievedOn: RETRIEVED_ON,
  };
}

function fact(overrides: Partial<ProposedFact> = {}): ProposedFact {
  return {
    factId: 'fact-1',
    value: '0123-456-789',
    supportingPassage: DEED_LINE,
    supportingLocator: `document:doc-deed;sha256:${SHA};line:1`,
    sourceId: documentSourceId(TASK_ID, 'doc-deed'),
    claimType: 'document-extract',
    derivation: 'direct-source-quotation',
    ...overrides,
  };
}

function packet(overrides: Partial<ResearchPacket> = {}): ResearchPacket {
  const theFact = overrides.proposedFacts?.[0] ?? fact();
  return {
    packetVersion: 1,
    packetId: documentResearchPacketId(TASK_ID, FIELD),
    task: documentResearchTask(assignment, FIELD),
    catalogRowId: FIELD,
    value: '0123-456-789',
    resolutionStatus: 'evidenced',
    proposedFacts: [theFact],
    sources: [documentSourceRecordFor(assignment.documents[0]!)],
    supportingPassages: [
      {
        factId: theFact.factId,
        sourceId: theFact.sourceId,
        passage: theFact.supportingPassage,
        locator: theFact.supportingLocator,
      },
    ],
    conflicts: [],
    authoritiesSearched: [],
    openQuestions: [],
    limitations: { toolLimitations: [], inputLimitations: [] },
    usage: { toolCalls: 0, elapsedMs: 0 },
    producedAt: AT,
    ...overrides,
  };
}

const result = (packets: ResearchPacket[], assignmentSha256 = SHA): DocumentResearchResult =>
  DocumentResearchResult.parse({
    formatVersion: 'document-research-1',
    taskId: TASK_ID,
    assignmentSha256,
    packets,
  });

describe('DocumentResearchAssignment', () => {
  it('accepts a well-formed assignment', () => {
    expect(() => DocumentResearchAssignment.parse(assignment)).not.toThrow();
  });

  it('requires at least one field and one document', () => {
    expect(() => DocumentResearchAssignment.parse({ ...assignment, fieldIds: [] })).toThrow();
    expect(() => DocumentResearchAssignment.parse({ ...assignment, documents: [] })).toThrow();
  });

  it('rejects duplicate field IDs and document IDs', () => {
    expect(() =>
      DocumentResearchAssignment.parse({ ...assignment, fieldIds: [FIELD, FIELD] }),
    ).toThrow(/duplicate field ID/);
    expect(() =>
      DocumentResearchAssignment.parse({
        ...assignment,
        documents: [assignment.documents[0]!, assignment.documents[0]!],
      }),
    ).toThrow(/duplicate document ID/);
  });

  it('rejects documents that claim metadata PB-022 never records', () => {
    expect(() =>
      DocumentResearchAssignment.parse({
        ...assignment,
        documents: [{ ...assignment.documents[0]!, sizeBytes: 0 }],
      }),
    ).toThrow();
    expect(() =>
      DocumentResearchAssignment.parse({
        ...assignment,
        documents: [{ ...assignment.documents[0]!, sha256: 'NOPE' }],
      }),
    ).toThrow();
  });

  it('only accepts hash-bound artifact path shapes', () => {
    expect(() =>
      DocumentResearchAssignment.parse({
        ...assignment,
        artifacts: { ...assignment.artifacts, extractionPath: 'research/other.json' },
      }),
    ).toThrow();
  });
});

describe('DocumentResearchResult', () => {
  it('requires at least one packet naming its catalogRowId', () => {
    expect(() => result([])).toThrow();
    const unnamed = packet();
    delete (unnamed as Partial<ResearchPacket>).catalogRowId;
    expect(() => result([unnamed as ResearchPacket])).toThrow(/catalogRowId/);
  });

  it('rejects more than one packet per field', () => {
    expect(() => result([packet(), packet()])).toThrow(/more than one packet/);
  });
});

describe('deterministic identities', () => {
  it('gives the same task, field, and document the same IDs, and different ones different IDs', () => {
    expect(documentResearchTaskId(TASK_ID, FIELD)).toBe(documentResearchTaskId(TASK_ID, FIELD));
    expect(documentResearchTaskId(TASK_ID, FIELD)).not.toBe(
      documentResearchTaskId(TASK_ID, 'parcel.city'),
    );
    expect(documentResearchPacketId(TASK_ID, FIELD)).toMatch(/^packet-[0-9a-f]{16}$/);
    expect(documentSourceId(TASK_ID, 'doc-deed')).toMatch(/^docsrc-[0-9a-f]{16}$/);
    expect(documentSourceId(TASK_ID, 'doc-deed')).not.toBe(documentSourceId(TASK_ID, 'doc-notes'));
    expect(documentRef({ documentId: 'doc-deed', sha256: SHA })).toBe(
      `document:doc-deed;sha256:${SHA}`,
    );
  });
});

describe('validateDocumentResearchResult provenance rules', () => {
  it('accepts a result whose packets echo the assignment and quote the artifacts', () => {
    expect(() => validateDocumentResearchResult(result([packet()]), support())).not.toThrow();
  });

  it('rejects a result for another task', () => {
    const wrong = result([packet()]);
    wrong.taskId = 'other-task';
    expect(() => validateDocumentResearchResult(wrong, support())).toThrow(
      DocumentResearchValidationError,
    );
  });

  it('rejects a packet for a field outside the assignment', () => {
    const stray = packet({ catalogRowId: 'parcel.city' });
    stray.task = documentResearchTask(assignment, 'parcel.city') as ResearchTask;
    stray.packetId = documentResearchPacketId(TASK_ID, 'parcel.city');
    expect(() => validateDocumentResearchResult(result([stray]), support())).toThrow(
      /outside the assignment/,
    );
  });

  it('rejects a packet that does not echo the canonical task, packet ID, and producedAt', () => {
    const retasked = packet();
    retasked.task = { ...retasked.task, question: 'Free-form question from the model.' };
    expect(() => validateDocumentResearchResult(result([retasked]), support())).toThrow(
      /canonical task/,
    );
    const repacketed = packet({ packetId: 'packet-model-invented' });
    expect(() => validateDocumentResearchResult(result([repacketed]), support())).toThrow(
      /packetId must be/,
    );
    const retimed = packet({ producedAt: '2026-01-01T00:00:00.000Z' });
    expect(() => validateDocumentResearchResult(result([retimed]), support())).toThrow(
      /producedAt must be/,
    );
  });

  it('accepts an echoed task whose keys arrive in any order', () => {
    const reordered = packet();
    reordered.task = {
      createdAt: AT,
      assignedRole: 'document-researcher',
      jurisdictions: ['City of Example'],
      question: `Research the field ${FIELD} using only the assigned stakeholder documents for task ${TASK_ID}.`,
      catalogRowId: FIELD,
      taskId: documentResearchTaskId(TASK_ID, FIELD),
    };
    expect(() => validateDocumentResearchResult(result([reordered]), support())).not.toThrow();
  });

  it('rejects fabricated usage measurements; a packet carries only the placeholder', () => {
    const measured = packet({ usage: { toolCalls: 999_999, elapsedMs: 123_456 } });
    expect(() => validateDocumentResearchResult(result([measured]), support())).toThrow(
      /usage must be/,
    );
  });

  it('rejects sources that are not the assigned documents in canonical form', () => {
    // The packet is internally consistent (the fact cites its own source) so
    // the shared packet invariants pass and the PB-035 source rule fires.
    const invented = packet({
      proposedFacts: [
        fact({
          sourceId: 'src-invented',
          supportingLocator: 'document:doc-deed;sha256:' + SHA + ';line:1',
        }),
      ],
      sources: [
        {
          sourceId: 'src-invented',
          citation: 'Some county website',
          publisher: 'Anywhere',
          authority: 'agency-database',
          retrievedOn: RETRIEVED_ON,
        },
      ],
    });
    invented.supportingPassages = [
      {
        factId: 'fact-1',
        sourceId: 'src-invented',
        passage: invented.proposedFacts[0]!.supportingPassage,
        locator: invented.proposedFacts[0]!.supportingLocator!,
      },
    ];
    expect(() => validateDocumentResearchResult(result([invented]), support())).toThrow(
      /not an assigned stakeholder document/,
    );
    const tampered = packet();
    tampered.sources = [
      { ...documentSourceRecordFor(assignment.documents[0]!), citation: 'document:doc-deed' },
    ];
    expect(() => validateDocumentResearchResult(result([tampered]), support())).toThrow(
      /must embed the assigned document exactly/,
    );
  });

  it('rejects facts whose locator does not resolve into the reused artifacts', () => {
    const wrongPage = packet({
      proposedFacts: [fact({ supportingLocator: `document:doc-deed;sha256:${SHA};line:99` })],
    });
    expect(() => validateDocumentResearchResult(result([wrongPage]), support())).toThrow(
      /does not resolve/,
    );
    const otherDoc = packet({
      proposedFacts: [fact({ supportingLocator: `document:doc-other;sha256:${SHA};line:1` })],
    });
    expect(() => validateDocumentResearchResult(result([otherDoc]), support())).toThrow(
      /does not resolve/,
    );
    const noLocator = packet({ proposedFacts: [fact({ supportingLocator: undefined })] });
    expect(() => validateDocumentResearchResult(result([noLocator]), support())).toThrow(
      /exact document locator/,
    );
  });

  it('rejects paraphrased passages and values not quoted from the passage', () => {
    const paraphrased = packet({
      proposedFacts: [
        fact({ supportingPassage: 'The deed roughly indicates an APN of 0123-456-789.' }),
      ],
    });
    expect(() => validateDocumentResearchResult(result([paraphrased]), support())).toThrow(
      /not a verbatim quote/,
    );
    const interpreted = packet({
      proposedFacts: [fact({ value: '0123-456-789 (reformatted)' })],
    });
    expect(() => validateDocumentResearchResult(result([interpreted]), support())).toThrow(
      /not quoted from the fact's own supporting passage/,
    );
    // The value may exist elsewhere in the SAME stored locator text and still
    // be rejected: it must come from the passage the fact actually cites.
    const elsewhere = packet({
      proposedFacts: [
        fact({ supportingPassage: 'per the recorded deed', value: 'The APN is 0123-456-789' }),
      ],
    });
    expect(() => validateDocumentResearchResult(result([elsewhere]), support())).toThrow(
      /not quoted from the fact's own supporting passage/,
    );
  });

  it('requires exactly one supporting passage per fact, with no duplicates or gaps', () => {
    const factA = fact({ factId: 'fact-a' });
    const factB = fact({
      factId: 'fact-b',
      value: '987-654-321',
      supportingPassage: RECORDER_LINE,
      supportingLocator: `document:doc-deed;sha256:${SHA};line:2`,
    });
    const duplicated = packet({ proposedFacts: [factA, factB], value: '0123-456-789' });
    duplicated.supportingPassages = [
      {
        factId: 'fact-a',
        sourceId: factA.sourceId,
        passage: factA.supportingPassage,
        locator: factA.supportingLocator!,
      },
      {
        factId: 'fact-a',
        sourceId: factA.sourceId,
        passage: factA.supportingPassage,
        locator: factA.supportingLocator!,
      },
    ];
    expect(() => validateDocumentResearchResult(result([duplicated]), support())).toThrow(
      /exactly one supporting passage/,
    );
  });

  it('tolerates whitespace differences between the quote and the stored text', () => {
    const wrapped = packet({
      proposedFacts: [fact({ supportingPassage: `  ${DEED_LINE}\n` })],
    });
    expect(() => validateDocumentResearchResult(result([wrapped]), support())).not.toThrow();
  });

  it('demands a limitation when a fact quotes a low-confidence OCR page', () => {
    const silent = packet({
      proposedFacts: [fact({ supportingLocator: `document:doc-deed;sha256:${SHA};ocr-page:1` })],
    });
    (silent.supportingPassages ??= []).forEach((passage) => {
      passage.locator = `document:doc-deed;sha256:${SHA};ocr-page:1`;
    });
    expect(() => validateDocumentResearchResult(result([silent]), support())).toThrow(
      /low-confidence/,
    );
    const flagged = packet({
      proposedFacts: [fact({ supportingLocator: `document:doc-deed;sha256:${SHA};ocr-page:1` })],
      limitations: {
        toolLimitations: [],
        inputLimitations: [
          'OCR page 1 was recognized below the confidence threshold; values quoted from it are provisional.',
        ],
      },
    });
    flagged.supportingPassages = [
      {
        factId: 'fact-1',
        sourceId: flagged.proposedFacts[0]!.sourceId,
        passage: flagged.proposedFacts[0]!.supportingPassage,
        locator: flagged.proposedFacts[0]!.supportingLocator!,
      },
    ];
    expect(() => validateDocumentResearchResult(result([flagged]), support())).not.toThrow();
  });

  it('keeps conflicts honest: same-packet facts with genuinely different values', () => {
    const factA = fact({ factId: 'fact-deed', value: '0123-456-789' });
    const factB = fact({
      factId: 'fact-notes',
      value: '987-654-321',
      supportingPassage: RECORDER_LINE,
      supportingLocator: `document:doc-deed;sha256:${SHA};line:2`,
    });
    const conflicting = packet({
      proposedFacts: [factA, factB],
      value: undefined,
      resolutionStatus: 'conflicting',
      conflicts: [
        {
          conflictId: 'conflict-1',
          subjectId: FIELD,
          evidenceIds: ['fact-deed', 'fact-notes'],
          description: 'The deed and the recorder note disagree on the APN.',
          recordedAt: AT,
        },
      ],
    });
    conflicting.supportingPassages = conflicting.proposedFacts.map((theFact) => ({
      factId: theFact.factId,
      sourceId: theFact.sourceId,
      passage: theFact.supportingPassage,
      locator: theFact.supportingLocator!,
    }));
    expect(() => validateDocumentResearchResult(result([conflicting]), support())).not.toThrow();

    const agreeing = packet({
      proposedFacts: [factA, fact({ factId: 'fact-copy', value: '0123-456-789' })],
      value: undefined,
      resolutionStatus: 'conflicting',
      conflicts: [
        {
          conflictId: 'conflict-2',
          subjectId: FIELD,
          evidenceIds: ['fact-deed', 'fact-copy'],
          description: 'No real disagreement.',
          recordedAt: AT,
        },
      ],
    });
    agreeing.supportingPassages = agreeing.proposedFacts.map((theFact) => ({
      factId: theFact.factId,
      sourceId: theFact.sourceId,
      passage: theFact.supportingPassage,
      locator: theFact.supportingLocator!,
    }));
    expect(() => validateDocumentResearchResult(result([agreeing]), support())).toThrow(
      /no differing values/,
    );

    const crossPacket = packet({
      resolutionStatus: 'conflicting',
      value: undefined,
      conflicts: [
        {
          conflictId: 'conflict-3',
          subjectId: FIELD,
          evidenceIds: ['fact-elsewhere', 'fact-1'],
          description: 'Cites a fact from another packet.',
          recordedAt: AT,
        },
      ],
    });
    expect(() => validateDocumentResearchResult(result([crossPacket]), support())).toThrow(
      /same packet/,
    );
  });

  it('demands explicit limitations for not-found, unavailable, and requires-document', () => {
    const statusArgs: Record<
      'not-found' | 'unavailable' | 'requires-document',
      Partial<ResearchPacket>
    > = {
      'not-found': { proposedFacts: [fact()] },
      unavailable: { proposedFacts: [fact()] },
      'requires-document': {
        proposedFacts: [],
        supportingPassages: [],
        openQuestions: [
          {
            questionId: 'q-1',
            question: 'Which document records the APN?',
            blocker: 'No supplied document covers it.',
            requestedDocuments: [],
            raisedAt: AT,
          },
        ],
      },
    };
    for (const status of ['not-found', 'unavailable', 'requires-document'] as const) {
      const silent = packet({ resolutionStatus: status, value: undefined, ...statusArgs[status] });
      expect(() => validateDocumentResearchResult(result([silent]), support()), status).toThrow(
        /input limitation/,
      );
    }
    const said = packet({
      resolutionStatus: 'requires-document',
      value: undefined,
      ...statusArgs['requires-document'],
      limitations: {
        toolLimitations: [],
        inputLimitations: [
          'No assigned document records the APN; a title report is required. Absence here is not proof the condition does not exist.',
        ],
      },
    });
    expect(() => validateDocumentResearchResult(result([said]), support())).not.toThrow();
  });

  it("rejects a resolved value that is not one of the packet's quoted facts", () => {
    const inflated = packet({ value: '0123-456-789 (per my analysis)' });
    expect(() => validateDocumentResearchResult(result([inflated]), support())).toThrow(
      /not one of the packet's quoted facts/,
    );
  });

  it('rejects fact IDs repeated across packets for different fields', () => {
    const otherField = 'parcel.situs_address';
    const wideAssignment = { ...assignment, fieldIds: [FIELD, otherField] };
    const wideSupport = support({
      assignment: wideAssignment,
      tasks: new Map([
        [FIELD, documentResearchTask(wideAssignment, FIELD)],
        [otherField, documentResearchTask(wideAssignment, otherField)],
      ]),
    });
    const otherFieldPacket = packet({ catalogRowId: otherField });
    otherFieldPacket.task = documentResearchTask(wideAssignment, otherField);
    otherFieldPacket.packetId = documentResearchPacketId(TASK_ID, otherField);
    const parsed = DocumentResearchResult.parse({
      formatVersion: 'document-research-1',
      taskId: TASK_ID,
      assignmentSha256: SHA,
      packets: [packet(), otherFieldPacket],
    });
    // Both packets reuse factId "fact-1" — the second occurrence is rejected.
    expect(() => validateDocumentResearchResult(parsed, wideSupport)).toThrow(
      /more than one packet|appears in more than one packet/,
    );
  });
});

describe('parseDocumentResearchResult', () => {
  it('reports Zod shape errors and provenance errors distinctly', () => {
    expect(() => parseDocumentResearchResult({ formatVersion: 'nope' }, support())).toThrow();
    const bad = result([packet()]);
    bad.packets[0]!.proposedFacts[0]!.supportingLocator = `document:doc-deed;sha256:${SHA};page:404`;
    expect(() => parseDocumentResearchResult(bad, support())).toThrow(
      DocumentResearchValidationError,
    );
  });
});
