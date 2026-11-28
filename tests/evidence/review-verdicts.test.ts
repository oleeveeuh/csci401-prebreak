/**
 * PB-057 tests: how claim verification treats evidence that claims no value,
 * and values computed in code.
 *
 * - A quotation with no typed value states no value for its field: it is
 *   checked for source and wording, never reviewed, and does not set the
 *   field's verdict. A broken one keeps its verdict.
 * - A field whose only evidence is such quotations, with no value-bearing
 *   packet, is `unverifiable` and costs no review call.
 * - A packet value anchored only in such quotations is `unverifiable`.
 * - A computed value is judged as a derivation, through an injected
 *   re-deriver, never by the verbatim check on its statement.
 *
 * Pure and offline: the support is built by hand, the reviewer is a stub
 * that counts its calls, and no model provider is involved.
 */
import { describe, expect, it } from 'vitest';
import {
  verifySubjectClaims,
  type ClaimVerificationSupport,
  type DerivationRederiver,
  type PassageSupportRequest,
  type PassageSupportReviewer,
} from '../../src/evidence/verify-claims.js';
import type { EvidenceState } from '../../src/evidence/store.js';
import {
  DENSITY_CALC_VERSION,
  deterministicDensityRederiver,
} from '../../src/orchestration/standards-stage.js';
import { artifactHash, canonicalJson } from '../../src/orchestration/task-artifacts.js';
import { documentRef, type AssignedDocument } from '../../src/schemas/document-research.js';
import type { DocumentManifest } from '../../src/schemas/document-manifest.js';
import type { ProposedFact, SourceRecord } from '../../src/schemas/evidence.js';
import type { ResearchPacket } from '../../src/schemas/research-packet.js';
import type { ResearchRequest } from '../../src/schemas/research-request.js';
import {
  parseClaimVerificationRecord,
  type SubjectVerification,
  type TypedValueMapping,
  type VerificationCheck,
} from '../../src/schemas/verification.js';

const AT = '2026-11-27T00:00:00.000Z';
const NAME = 'land_use.base_zoning_name';
const DENSITY = 'standards.max_density';
const ZONE_CODE = 'land_use.base_zoning_code';
const COVERAGE = 'standards.max_lot_coverage';

const DOCUMENT: AssignedDocument = {
  documentId: 'ordinance',
  displayName: 'Synthetic zoning ordinance (fixture)',
  originalPath: 'ordinance.pdf',
  normalizedPath: 'ordinance.pdf',
  format: 'pdf',
  sizeBytes: 1024,
  sha256: 'a'.repeat(64),
};
const REF = documentRef(DOCUMENT);
const page = (n: number): string => `${REF};page:${n}`;

/** The stored text of the fixture document, by page. */
const PAGES: Record<number, string> = {
  8: 'Section 2.1 Agricultural Zones. The AE (Exclusive Agricultural) Zone is intended to preserve agricultural land (synthetic).',
  9: 'Maximum Density   1 DU/based on zone designation number (acres)   Maximum Parcel Coverage (10)   None (synthetic).',
};

const SOURCE: SourceRecord = {
  sourceId: 'source-ordinance',
  citation: REF,
  publisher: 'Synthetic County (fixture)',
  authority: 'primary-document',
  retrievedOn: '2026-11-27',
};
const LAYER: SourceRecord = {
  sourceId: 'source-zoning-layer',
  citation: 'Synthetic zoning layer (fixture)',
  publisher: 'Synthetic County (fixture)',
  authority: 'agency-database',
  retrievedOn: '2026-11-27',
};

/** A value read from page 8: a claim. */
const valueFact = (factId = 'fact-value', value = 'Exclusive Agricultural'): ProposedFact => ({
  factId,
  value,
  supportingPassage: PAGES[8]!,
  supportingLocator: page(8),
  sourceId: SOURCE.sourceId,
  claimType: 'document-extract',
  derivation: 'source-extracted-value',
});

/** A whole passage stored as a quotation: its value is the passage itself. */
const quotationFact = (factId: string, onPage: number, passage = PAGES[onPage]!): ProposedFact => ({
  factId,
  value: passage,
  supportingPassage: passage,
  supportingLocator: page(onPage),
  sourceId: SOURCE.sourceId,
  claimType: 'regulatory-standard',
  derivation: 'direct-source-quotation',
});

interface Stored {
  evidenceId: string;
  subjectId: string;
  fact: ProposedFact;
}
const stored = (subjectId: string, fact: ProposedFact): Stored => ({
  evidenceId: `evidence-${fact.factId}`,
  subjectId,
  fact,
});

/** An evidenced packet for the field, carrying these facts and this value. */
function packetFor(fieldId: string, value: string, facts: ProposedFact[]): ResearchPacket {
  return {
    packetVersion: 1,
    packetId: `packet-${fieldId}`,
    task: {
      taskId: `task-${fieldId}`,
      catalogRowId: fieldId,
      question: `What is ${fieldId}?`,
      jurisdictions: ['Synthetic County'],
      assignedRole: 'land-use-researcher',
      createdAt: AT,
    },
    catalogRowId: fieldId,
    resolutionStatus: 'evidenced',
    value,
    proposedFacts: facts,
    sources: [SOURCE],
    supportingPassages: [],
    conflicts: [],
    openQuestions: [],
    authoritiesSearched: [],
    limitations: { toolLimitations: [], inputLimitations: [] },
    usage: { toolCalls: 0, elapsedMs: 0 },
    producedAt: AT,
  } as unknown as ResearchPacket;
}

function supportWith(items: Stored[], packets: ResearchPacket[] = []): ClaimVerificationSupport {
  const state = {
    taskId: 'pb057-task',
    assignments: packets.map((entry) => entry.task),
    sources: [SOURCE, LAYER],
    facts: items.map((item) => item.fact),
    evidence: items.map((item) => ({
      ...item,
      confidence: 'medium',
      confidenceRationale: 'Test proposal.',
      recordedAt: AT,
    })),
    conflicts: [],
    packets,
    exportSources: [],
  } as unknown as EvidenceState;
  return {
    request: {
      taskId: 'pb057-task',
      requestedFieldIds: [NAME, DENSITY, ZONE_CODE, COVERAGE],
      subject: { apn: '000-000-00', state: 'CA' },
    } as unknown as ResearchRequest,
    manifest: {} as DocumentManifest,
    state,
    documents: new Map([[DOCUMENT.documentId, DOCUMENT]]),
    locators: new Map([
      [
        DOCUMENT.documentId,
        new Map(
          Object.entries(PAGES).map(([n, text]) => [`page:${n}`, { text, lowConfidence: false }]),
        ),
      ],
    ]),
  };
}

/** A stub reviewer that records every request and gives one outcome. */
function countingReviewer(outcome: 'supports' | 'insufficient' = 'supports') {
  const calls: PassageSupportRequest[] = [];
  const reviewer: PassageSupportReviewer = {
    name: 'stub-reviewer',
    version: '1',
    reviewSupport: (request) => {
      calls.push(request);
      return { outcome, rationale: `the stub reviewer ${outcome} the passage.` };
    },
  };
  return { reviewer, calls };
}

function verify(
  subjectId: string,
  support: ClaimVerificationSupport,
  options: {
    reviewer?: PassageSupportReviewer | null;
    mappings?: TypedValueMapping[];
    rederiver?: DerivationRederiver | null;
  } = {},
): SubjectVerification {
  return verifySubjectClaims(subjectId, support, {
    typedValueMappings: options.mappings ?? [],
    reviewer: options.reviewer ?? null,
    ...(options.rederiver !== undefined ? { rederiver: options.rederiver } : {}),
  });
}

/** Wrap one subject in a record and run the record validator over it. */
function asRecord(subject: SubjectVerification) {
  const counts = { subjects: 1, verified: 0, unsupported: 0, contradicted: 0, unverifiable: 0 };
  counts[subject.verdict] += 1;
  return parseClaimVerificationRecord({
    formatVersion: 'claim-verification-1',
    recordVersion: 1,
    verificationId: 'claim-verify-0000000000000000',
    taskId: 'pb057-task',
    stateSha256: 'b'.repeat(64),
    extractionPath: `research/extractions/extraction-${'c'.repeat(64)}.json`,
    ocrPath: null,
    typedValueMappings: [],
    reviewer: null,
    verifiedOn: '2026-11-27',
    subjects: [subject],
    counts,
    unresolvedSourceIds: [],
    limitations: [],
  });
}

const checkOf = (entry: { checks: VerificationCheck[] }, suffix: string) =>
  entry.checks.find((check) => check.checkId.endsWith(`#${suffix}`));

describe('PB-057: a quotation that claims no value is not a claim', () => {
  it('reviews the value once, not the quotation, and verifies the field when the review supports', () => {
    const value = valueFact();
    const quotation = quotationFact('fact-quotation', 8);
    const support = supportWith(
      [stored(NAME, value), stored(NAME, quotation)],
      [packetFor(NAME, 'Exclusive Agricultural', [value, quotation])],
    );
    const { reviewer, calls } = countingReviewer('supports');
    const subject = verify(NAME, support, { reviewer });

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      fieldId: NAME,
      proposedValue: 'Exclusive Agricultural',
      typedValue: null,
    });
    expect(subject.verdict).toBe('verified');
    const byFact = new Map(subject.candidates.map((entry) => [entry.factId, entry]));
    expect(byFact.get('fact-value')).toMatchObject({ verdict: 'verified' });
    expect(byFact.get('fact-value')).not.toHaveProperty('claimsValue');
    // The quotation's deterministic checks ran and passed, and it says why it was not reviewed.
    const set = byFact.get('fact-quotation')!;
    expect(set).toMatchObject({ verdict: 'unverifiable', claimsValue: false });
    expect(checkOf(set, 'source')?.passed).toBe(true);
    expect(checkOf(set, 'verbatim')?.passed).toBe(true);
    expect(checkOf(set, 'review')).toBeUndefined();
    expect(checkOf(set, 'claim')).toMatchObject({ passed: false });
    expect(checkOf(set, 'claim')!.note).toContain('not sent for support review');
    expect(subject.notes.join(' ')).toContain(
      `Quotation fact-quotation states no value for ${NAME}`,
    );
    // The packet value is anchored in the reviewed value, not in the quotation.
    expect(subject.checks.find((check) => check.checkId.endsWith('#value-anchor'))).toMatchObject({
      passed: true,
    });
    // The record validator accepts a verified subject beside a set-aside quotation.
    expect(asRecord(subject).subjects[0]!.verdict).toBe('verified');
  });

  it('still lets the value candidate set the verdict when its review fails', () => {
    const support = supportWith([
      stored(NAME, valueFact()),
      stored(NAME, quotationFact('fact-quotation', 8)),
    ]);
    const { reviewer, calls } = countingReviewer('insufficient');
    const subject = verify(NAME, support, { reviewer });
    expect(calls).toHaveLength(1);
    expect(subject.verdict).toBe('unsupported');
  });

  it('gives a field with only a quotation "unverifiable", the no-claim note, and no review call', () => {
    const support = supportWith([stored(COVERAGE, quotationFact('fact-coverage', 9))]);
    const { reviewer, calls } = countingReviewer('supports');
    const subject = verify(COVERAGE, support, { reviewer });
    expect(calls).toHaveLength(0);
    expect(subject.verdict).toBe('unverifiable');
    expect(subject.candidates[0]).toMatchObject({ verdict: 'unverifiable', claimsValue: false });
    expect(checkOf(subject, 'no-claim')).toMatchObject({
      passed: false,
      method: 'catalog-rule',
      note: `no value is claimed for ${COVERAGE}: 1 quotation was checked for source and wording only; no support review was made.`,
    });
    // The same without a reviewer configured: the verdict does not depend on one.
    expect(verify(COVERAGE, support).verdict).toBe('unverifiable');
    expect(asRecord(subject).subjects[0]!.verdict).toBe('unverifiable');
  });

  it('reviews a quotation that has a typed value, with that typed value, as before', () => {
    const quotation = quotationFact('fact-quotation', 8);
    const support = supportWith([stored(NAME, quotation)]);
    const { reviewer, calls } = countingReviewer('supports');
    const typed = { kind: 'text' as const, value: 'Exclusive Agricultural' };
    const subject = verify(NAME, support, {
      reviewer,
      mappings: [{ evidenceId: 'evidence-fact-quotation', value: typed }],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ proposedValue: PAGES[8], typedValue: typed });
    expect(subject.verdict).toBe('verified');
    expect(subject.candidates[0]).not.toHaveProperty('claimsValue');
    expect(checkOf(subject.candidates[0]!, 'typed')?.passed).toBe(true);
    expect(checkOf(subject, 'no-claim')).toBeUndefined();
  });

  it('still reviews a quotation-derivation fact whose value is a short span of its passage', () => {
    // A document researcher may propose a quoted span as the value under the
    // quotation derivation. That value is a claim, so it is reviewed as before.
    const span = { ...quotationFact('fact-span', 8), value: 'Exclusive Agricultural' };
    const { reviewer, calls } = countingReviewer('supports');
    const subject = verify(NAME, supportWith([stored(NAME, span)]), { reviewer });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ proposedValue: 'Exclusive Agricultural', typedValue: null });
    expect(subject.verdict).toBe('verified');
    expect(subject.candidates[0]).not.toHaveProperty('claimsValue');
    expect(checkOf(subject, 'no-claim')).toBeUndefined();
  });

  it('keeps a quotation that is not verbatim unsupported, and lets it set the verdict', () => {
    const broken = quotationFact(
      'fact-broken',
      8,
      'The AE Zone permits anything (not in the text).',
    );
    // Alone, it fails as before and is not set aside.
    const alone = verify(NAME, supportWith([stored(NAME, broken)]), {
      reviewer: countingReviewer().reviewer,
    });
    expect(alone.candidates[0]).toMatchObject({ verdict: 'unsupported' });
    expect(alone.candidates[0]).not.toHaveProperty('claimsValue');
    expect(checkOf(alone.candidates[0]!, 'verbatim')?.passed).toBe(false);
    expect(alone.verdict).toBe('unsupported');
    expect(checkOf(alone, 'no-claim')!.note).toContain(
      '1 failed those checks and keep its verdict',
    );
    // Beside a verified value, it still holds the field down: nothing improves by being broken.
    const { reviewer, calls } = countingReviewer('supports');
    const beside = verify(NAME, supportWith([stored(NAME, valueFact()), stored(NAME, broken)]), {
      reviewer,
    });
    expect(calls).toHaveLength(1);
    expect(beside.verdict).toBe('unsupported');
  });

  it('never verifies a packet value anchored only in an unreviewed quotation', () => {
    const quotation = quotationFact('fact-quotation', 8);
    const support = supportWith(
      [stored(NAME, quotation)],
      [packetFor(NAME, 'Exclusive Agricultural', [quotation])],
    );
    const { reviewer, calls } = countingReviewer('supports');
    const subject = verify(NAME, support, { reviewer });
    expect(calls).toHaveLength(0);
    expect(subject.verdict).toBe('unverifiable');
    const anchor = subject.checks.find((check) => check.checkId.endsWith('#value-anchor'))!;
    expect(anchor.passed).toBe(false);
    expect(anchor.note).toContain('carried only by quotation fact-quotation');
    // A value-bearing packet is a claim, so the no-claim rule does not apply.
    expect(checkOf(subject, 'no-claim')).toBeUndefined();
    expect(asRecord(subject).subjects[0]!.verdict).toBe('unverifiable');
  });

  it('refuses a record that marks a no-claim quotation anything but unverifiable', () => {
    const subject = verify(COVERAGE, supportWith([stored(COVERAGE, quotationFact('fact-q', 9))]));
    const tampered = {
      ...subject,
      candidates: [{ ...subject.candidates[0]!, verdict: 'unsupported' as const }],
    };
    expect(() => asRecord(tampered)).toThrow(/claims no value but is unsupported/);
  });
});

describe('PB-057: subjects outside the rule stay byte-identical', () => {
  // Pinned from 46a1da7 (before PB-057): the same inputs gave these bytes.
  it('a subject whose candidates are all values', () => {
    const value = valueFact();
    const support = supportWith(
      [stored(NAME, value)],
      [packetFor(NAME, 'Exclusive Agricultural', [value])],
    );
    const subject = verify(NAME, support, { reviewer: countingReviewer('supports').reviewer });
    expect(artifactHash(canonicalJson(subject))).toBe(
      'e7c2c91aca09e3d720989146a0d824f61cf4c8a14913ac9f3d75bdaf427cbd54',
    );
  });

  it('a quotation with a typed value whose review succeeds', () => {
    const quotation = quotationFact('fact-quotation', 8);
    const support = supportWith(
      [stored(NAME, quotation)],
      [packetFor(NAME, 'Exclusive Agricultural', [quotation])],
    );
    const subject = verify(NAME, support, {
      reviewer: countingReviewer('supports').reviewer,
      mappings: [
        {
          evidenceId: 'evidence-fact-quotation',
          value: { kind: 'text', value: 'Exclusive Agricultural' },
        },
      ],
    });
    expect(artifactHash(canonicalJson(subject))).toBe(
      '41e41c8acf3375322d1a17fdb8577a999b947215a73590d7677779b23bb76bcf',
    );
  });
});

describe('PB-057: a value computed in code is judged as a derivation', () => {
  const ZONE = 'AE20';
  const densityQuotation = quotationFact('fact-density-quotation', 9);
  const zoning: ProposedFact = {
    factId: 'fact-zone',
    value: ZONE,
    supportingPassage: `ZONE_BASE ${ZONE}`,
    supportingLocator: 'OBJECTID 670',
    sourceId: LAYER.sourceId,
    claimType: 'document-extract',
    derivation: 'source-extracted-value',
  };
  /** The fact ingestDeterministicDensity writes for this quotation and zone. */
  const computed = (value = '0.05 du/acre'): ProposedFact => ({
    factId: 'fact-density',
    value,
    normalizedValue: { numeric: 0.05, unit: 'du/acre' },
    supportingPassage: `Density ${value} derived arithmetically: 1 / ${ZONE} zone designation number. Source quotation evidence: evidence-fact-density-quotation.`,
    supportingLocator: page(9),
    sourceId: SOURCE.sourceId,
    claimType: 'regulatory-standard',
    derivation: 'arithmetic-from-cited-inputs',
    assumptions: [`AE-zone pattern: 1 du per zone-designation-number acres (zone = ${ZONE})`],
    calculationVersion: DENSITY_CALC_VERSION,
  });
  const densitySupport = (fact: ProposedFact, withZone = true): ClaimVerificationSupport =>
    supportWith([
      stored(DENSITY, densityQuotation),
      stored(DENSITY, fact),
      ...(withZone ? [stored(ZONE_CODE, zoning)] : []),
    ]);
  const derivedOf = (subject: SubjectVerification) =>
    subject.candidates.find((entry) => entry.factId === 'fact-density')!;

  it('is never unsupported for the verbatim reason, even with no re-deriver', () => {
    const { reviewer, calls } = countingReviewer('supports');
    const subject = verify(DENSITY, densitySupport(computed()), { reviewer });
    const derived = derivedOf(subject);
    expect(derived.verdict).toBe('unverifiable');
    expect(checkOf(derived, 'verbatim')).toBeUndefined();
    expect(checkOf(derived, 'derivation')).toMatchObject({
      method: 'derivation-recomputed',
      passed: false,
      note: 'derivation arithmetic-from-cited-inputs is not re-runnable by this service, so the claim cannot be verified',
    });
    expect(subject.verdict).toBe('unverifiable');
    expect(calls).toHaveLength(0);
  });

  it('is verified by the density re-deriver when the arithmetic matches', () => {
    const { reviewer, calls } = countingReviewer('supports');
    const subject = verify(DENSITY, densitySupport(computed()), {
      reviewer,
      rederiver: deterministicDensityRederiver(),
    });
    const derived = derivedOf(subject);
    expect(derived).toMatchObject({ verdict: 'verified', basis: 'derivation' });
    expect(checkOf(derived, 'derivation')).toMatchObject({
      method: 'derivation-recomputed',
      passed: true,
    });
    expect(checkOf(derived, 'derivation')!.note).toContain(
      'evidence-fact-density-quotation, evidence-fact-zone: the value matches',
    );
    // The quotation it reads claims no value and is set aside; nothing was reviewed.
    expect(subject.verdict).toBe('verified');
    expect(calls).toHaveLength(0);
    expect(asRecord(subject).subjects[0]!.verdict).toBe('verified');
  });

  it('is contradicted when the stored value is not what the rule gives', () => {
    const subject = verify(DENSITY, densitySupport(computed('0.1 du/acre')), {
      rederiver: deterministicDensityRederiver(),
    });
    const derived = derivedOf(subject);
    expect(derived.verdict).toBe('contradicted');
    expect(checkOf(derived, 'derivation')!.note).toContain(
      'the rule gives "0.05 du/acre", not the claimed value',
    );
    expect(subject.verdict).toBe('contradicted');
  });

  it('is unverifiable when an input cannot be confirmed from stored evidence', () => {
    const rederiver = deterministicDensityRederiver();
    // No zone code stored: the runner's configured fallback is never assumed.
    const noZone = derivedOf(verify(DENSITY, densitySupport(computed(), false), { rederiver }));
    expect(noZone.verdict).toBe('unverifiable');
    expect(checkOf(noZone, 'derivation')!.note).toContain('no land_use.base_zoning_code is stored');
    // The quoted provision is missing.
    const noQuotation = derivedOf(
      verify(DENSITY, supportWith([stored(DENSITY, computed()), stored(ZONE_CODE, zoning)]), {
        rederiver,
      }),
    );
    expect(noQuotation.verdict).toBe('unverifiable');
    expect(checkOf(noQuotation, 'derivation')!.note).toContain(
      '0 standards.max_density quotations are stored',
    );
    // Two zone codes disagree.
    const second = { ...zoning, factId: 'fact-zone-2', value: 'AE40' };
    const twoZones = derivedOf(
      verify(
        DENSITY,
        supportWith([
          stored(DENSITY, densityQuotation),
          stored(DENSITY, computed()),
          stored(ZONE_CODE, zoning),
          stored(ZONE_CODE, second),
        ]),
        { rederiver },
      ),
    );
    expect(twoZones.verdict).toBe('unverifiable');
    expect(checkOf(twoZones, 'derivation')!.note).toContain(
      '2 different land_use.base_zoning_code',
    );
  });

  it('leaves a computed value it does not know to the not-re-runnable rule', () => {
    const rederiver = deterministicDensityRederiver();
    const other = { ...computed(), calculationVersion: 'some-other-rule' };
    const derived = derivedOf(verify(DENSITY, densitySupport(other), { rederiver }));
    expect(derived.verdict).toBe('unverifiable');
    expect(checkOf(derived, 'derivation')!.note).toContain('is not re-runnable by this service');
  });
});
