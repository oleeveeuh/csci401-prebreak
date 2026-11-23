/**
 * PB-058 tests: verification of values read from saved, hash-checked lookup
 * records. The Sanger saved-record reader re-derives each value from the
 * bundle record its source and locator name; a match verifies with basis
 * `saved-record`, and a record whose value or bytes changed never verifies.
 * Values the request itself supplied keep a basis of their own.
 */
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  verifySubjectClaims,
  type ClaimVerificationSupport,
  type SavedRecordReader,
} from '../../src/evidence/verify-claims.js';
import {
  SANGER_CASE_CONFIG,
  runEvaluationCase,
  sangerCaseResolvers,
} from '../../src/evaluation/run-case.js';
import { sangerSavedRecordReader } from '../../src/evaluation/sanger-resolvers.js';
import type { EvidenceState } from '../../src/evidence/store.js';
import type { DocumentManifest } from '../../src/schemas/document-manifest.js';
import type { ProposedFact, SourceRecord } from '../../src/schemas/evidence.js';
import type { ResearchRequest } from '../../src/schemas/research-request.js';
import {
  parseClaimVerificationRecord,
  type ClaimVerificationRecord,
  type SubjectVerification,
} from '../../src/schemas/verification.js';

const BUNDLE = resolve('examples/evaluation/sanger-run-01');
const ZONING_FILE = 'sources/fresno-county/county-zoning-site.json';
const FLOOD_FILE = 'sources/fema/nfhl-flood-zones-site.json';
// Kept out of git, so CI runs without it.
const hasParcels = existsSync(join(BUNDLE, 'sources/fresno-county/county-parcels.geojson'));
const AT = '2026-11-18T00:00:00.000Z';
const RUN_DATE = '2026-11-18';
const ANCHOR = '332-100-04';

const temporary: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'pb058-'));
  temporary.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of temporary) rmSync(dir, { recursive: true, force: true });
});

interface ManifestSource {
  id: string;
  file: string;
  title: string;
  publisher: string;
  url: string;
  sha256: string;
}
const manifestOf = (bundle: string): ManifestSource[] =>
  (
    JSON.parse(readFileSync(join(bundle, 'sources.manifest.json'), 'utf8')) as {
      sources: ManifestSource[];
    }
  ).sources;

/** A copy of the bundle's JSON sources (no PDFs), so tests can change saved records. */
function bundleCopy(): string {
  const copy = join(tempDir(), 'bundle');
  cpSync(BUNDLE, copy, { recursive: true, filter: (source) => !source.endsWith('.pdf') });
  return copy;
}

/** Rewrite one saved record; `rehash` also updates the manifest so the bytes still check. */
function editRecord(
  bundle: string,
  file: string,
  edit: (saved: { features: { attributes: Record<string, unknown> }[] }) => void,
  rehash: boolean,
): void {
  const saved = JSON.parse(readFileSync(join(bundle, file), 'utf8')) as {
    features: { attributes: Record<string, unknown> }[];
  };
  edit(saved);
  const bytes = JSON.stringify(saved);
  writeFileSync(join(bundle, file), bytes);
  if (!rehash) return;
  const manifestPath = join(bundle, 'sources.manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    sources: { file: string; sha256: string }[];
  };
  manifest.sources.find((source) => source.file === file)!.sha256 = createHash('sha256')
    .update(bytes)
    .digest('hex');
  writeFileSync(manifestPath, JSON.stringify(manifest));
}

const REQUESTED = [
  'parcel.apn',
  'parcel.state',
  'parcel.county',
  'parcel.gross_acres',
  'parcel.boundary',
  'jurisdiction.planning_agency',
  'jurisdiction.controlling_entity',
  'land_use.base_zoning_code',
  'physical.flood_zone',
];

const REQUEST_SOURCE: SourceRecord = {
  sourceId: 'source-request',
  citation: 'inputs/research-request.json (validated subject; customer-supplied values)',
  publisher: 'Stakeholder request',
  authority: 'primary-document',
  retrievedOn: RUN_DATE,
};

/** The stored source a stage records for one bundle entry. */
function sourceFor(bundle: string, id: string): SourceRecord {
  const entry = manifestOf(bundle).find((candidate) => candidate.id === id)!;
  return {
    sourceId: `source-${id}`,
    citation: entry.title,
    publisher: entry.publisher,
    authority: 'agency-database',
    retrievedOn: RUN_DATE,
    url: entry.url,
  };
}

interface Claim {
  fieldId: string;
  value: string;
  locator: string;
  source: SourceRecord;
  passage?: string;
}

/** Verification support holding exactly these claims; no documents are needed. */
function supportWith(
  claims: Claim[],
  subject: Record<string, string> = {
    apn: ANCHOR,
    county: 'Fresno County',
    jurisdiction: 'Fresno County',
    state: 'CA',
  },
): ClaimVerificationSupport {
  const facts: ProposedFact[] = claims.map((claim, index) => ({
    factId: `fact-${index}`,
    value: claim.value,
    supportingPassage: claim.passage ?? `Saved record value ${claim.value}`,
    supportingLocator: claim.locator,
    sourceId: claim.source.sourceId,
    claimType: 'document-extract',
    derivation: claim.source === REQUEST_SOURCE ? 'customer-provided' : 'source-extracted-value',
  }));
  const sources = [...new Map(claims.map((claim) => [claim.source.sourceId, claim.source]))];
  const state = {
    taskId: 'pb058-task',
    assignments: [],
    sources: sources.map(([, source]) => source),
    facts,
    evidence: claims.map((claim, index) => ({
      evidenceId: `evidence-${index}`,
      subjectId: claim.fieldId,
      fact: facts[index]!,
      confidence: 'medium',
      confidenceRationale: 'Test proposal.',
      recordedAt: AT,
    })),
    conflicts: [],
    packets: [],
    exportSources: [],
  } as EvidenceState;
  return {
    request: {
      taskId: 'pb058-task',
      requestedFieldIds: REQUESTED,
      subject,
    } as unknown as ResearchRequest,
    manifest: {} as DocumentManifest,
    state,
    documents: new Map(),
    locators: new Map(),
  };
}

const verify = (
  fieldId: string,
  support: ClaimVerificationSupport,
  recordReader: SavedRecordReader | null,
): SubjectVerification =>
  verifySubjectClaims(fieldId, support, { typedValueMappings: [], reviewer: null, recordReader });

const zoningClaim = (bundle: string, value = 'AE20', locator = 'OBJECTID 670'): Claim => ({
  fieldId: 'land_use.base_zoning_code',
  value,
  locator,
  source: sourceFor(bundle, 'county-zoning-site'),
});

/** The zoning layer's one feature, as saved. */
const savedZone = (): { OBJECTID: number; ZONE_BASE: string } =>
  (
    JSON.parse(readFileSync(join(BUNDLE, ZONING_FILE), 'utf8')) as {
      features: { attributes: { OBJECTID: number; ZONE_BASE: string } }[];
    }
  ).features[0]!.attributes;

/** Wrap one subject in a record and run the schema's cross-validation over it. */
function validated(subject: SubjectVerification): ClaimVerificationRecord {
  const counts = { subjects: 1, verified: 0, unsupported: 0, contradicted: 0, unverifiable: 0 };
  counts[subject.verdict] += 1;
  return parseClaimVerificationRecord({
    formatVersion: 'claim-verification-1',
    recordVersion: 1,
    verificationId: 'claim-verify-0123456789abcdef',
    taskId: 'pb058-task',
    stateSha256: 'a'.repeat(64),
    extractionPath: `research/extractions/extraction-${'b'.repeat(64)}.json`,
    ocrPath: null,
    typedValueMappings: [],
    reviewer: null,
    recordReader: { name: 'sanger-saved-records', version: '1' },
    verifiedOn: RUN_DATE,
    subjects: [subject],
    counts,
    unresolvedSourceIds: [],
    limitations: [],
  });
}

describe('PB-058: values from saved lookup records', () => {
  it('verifies a zoning value re-derived from the hash-checked record, with no reviewer', () => {
    const zone = savedZone();
    const support = supportWith([zoningClaim(BUNDLE, zone.ZONE_BASE, `OBJECTID ${zone.OBJECTID}`)]);
    const subject = verify('land_use.base_zoning_code', support, sangerSavedRecordReader(BUNDLE));
    expect(subject.verdict).toBe('verified');
    const candidate = subject.candidates[0]!;
    expect(candidate.basis).toBe('saved-record');
    expect(candidate.checks.map((check) => check.method)).toEqual([
      'source-consistency',
      'derivation-recomputed',
    ]);
    const sha256 = manifestOf(BUNDLE).find((entry) => entry.id === 'county-zoning-site')!.sha256;
    expect(candidate.checks[0]!.note).toContain(`county-zoning-site (sha256 ${sha256})`);
    expect(validated(subject).subjects[0]!.verdict).toBe('verified');
  });

  it('stays unverifiable for lack of a document when no reader is configured', () => {
    const zone = savedZone();
    const support = supportWith([zoningClaim(BUNDLE, zone.ZONE_BASE, `OBJECTID ${zone.OBJECTID}`)]);
    const subject = verify('land_use.base_zoning_code', support, null);
    expect(subject.verdict).toBe('unverifiable');
    expect(subject.candidates[0]!.checks[0]!.note).toContain(
      'does not resolve to any confirmed document',
    );
  });

  it('fails verification when the saved record holds a different value', () => {
    const bundle = bundleCopy();
    editRecord(
      bundle,
      ZONING_FILE,
      (saved) => {
        saved.features[0]!.attributes['ZONE_BASE'] = 'AL40';
      },
      true,
    );
    const zone = savedZone();
    const support = supportWith([zoningClaim(bundle, zone.ZONE_BASE, `OBJECTID ${zone.OBJECTID}`)]);
    const subject = verify('land_use.base_zoning_code', support, sangerSavedRecordReader(bundle));
    expect(subject.verdict).toBe('contradicted');
    const rederived = subject.candidates[0]!.checks.find((check) =>
      check.checkId.endsWith('#rederived'),
    )!;
    expect(rederived.passed).toBe(false);
    expect(rederived.note).toContain('the record gives "AL40"');
  });

  it('refuses a saved record whose bytes no longer match the manifest', () => {
    const bundle = bundleCopy();
    editRecord(
      bundle,
      ZONING_FILE,
      (saved) => {
        saved.features[0]!.attributes['ZONE_BASE'] = 'AL40';
      },
      false,
    );
    const zone = savedZone();
    const support = supportWith([zoningClaim(bundle, zone.ZONE_BASE, `OBJECTID ${zone.OBJECTID}`)]);
    const subject = verify('land_use.base_zoning_code', support, sangerSavedRecordReader(bundle));
    expect(subject.verdict).toBe('unverifiable');
    expect(subject.candidates[0]!.basis).toBe('saved-record');
    expect(subject.candidates[0]!.checks[0]!.note).toContain(
      'no longer matches its recorded SHA-256',
    );
  });

  it('does not verify a locator the record does not hold, or a split-zoned site', () => {
    const missing = verify(
      'land_use.base_zoning_code',
      supportWith([zoningClaim(BUNDLE, savedZone().ZONE_BASE, 'OBJECTID 999999')]),
      sangerSavedRecordReader(BUNDLE),
    );
    expect(missing.verdict).toBe('unsupported');
    expect(missing.candidates[0]!.checks[0]!.note).toContain('no feature has OBJECTID 999999');

    const bundle = bundleCopy();
    editRecord(
      bundle,
      ZONING_FILE,
      (saved) => {
        saved.features.push({
          attributes: { ...saved.features[0]!.attributes, OBJECTID: 1, ZONE_BASE: 'AL40' },
        });
      },
      true,
    );
    const zone = savedZone();
    const split = verify(
      'land_use.base_zoning_code',
      supportWith([zoningClaim(bundle, zone.ZONE_BASE, `OBJECTID ${zone.OBJECTID}`)]),
      sangerSavedRecordReader(bundle),
    );
    expect(split.verdict).toBe('unsupported');
    expect(split.candidates[0]!.checks[0]!.note).toContain('2 zones intersect the site');
  });

  it('verifies the flood zone and the County jurisdiction fields from their saved records', () => {
    const flood = (
      JSON.parse(readFileSync(join(BUNDLE, FLOOD_FILE), 'utf8')) as {
        features: { attributes: { FLD_AR_ID: string; FLD_ZONE: string; ZONE_SUBTY: string } }[];
      }
    ).features[0]!.attributes;
    const cityLimits = sourceFor(BUNDLE, 'county-city-limits-33210004');
    const support = supportWith([
      {
        fieldId: 'physical.flood_zone',
        value: `Zone ${flood.FLD_ZONE} (${flood.ZONE_SUBTY})`,
        locator: `FLD_AR_ID ${flood.FLD_AR_ID}`,
        source: sourceFor(BUNDLE, 'fema-nfhl-flood-zones-site'),
      },
      ...['parcel.county', 'jurisdiction.planning_agency', 'jurisdiction.controlling_entity'].map(
        (fieldId) => ({
          fieldId,
          value: 'Fresno County',
          locator: 'resolver:sanger-saved-jurisdiction',
          source: cityLimits,
        }),
      ),
    ]);
    const reader = sangerSavedRecordReader(BUNDLE);
    for (const fieldId of [
      'physical.flood_zone',
      'parcel.county',
      'jurisdiction.planning_agency',
      'jurisdiction.controlling_entity',
    ]) {
      const subject = verify(fieldId, support, reader);
      expect(subject.verdict, fieldId).toBe('verified');
      expect(subject.candidates[0]!.basis, fieldId).toBe('saved-record');
    }
  });

  it("does not verify another parcel's city-limit export for the subject", () => {
    const support = supportWith([
      {
        fieldId: 'parcel.county',
        value: 'Fresno County',
        locator: 'resolver:sanger-saved-jurisdiction',
        source: sourceFor(BUNDLE, 'county-city-limits-33208039'),
      },
    ]);
    const subject = verify('parcel.county', support, sangerSavedRecordReader(BUNDLE));
    expect(subject.verdict).toBe('unsupported');
    expect(subject.candidates[0]!.checks[0]!.note).toContain("is not the subject parcel's export");
  });

  it.skipIf(!hasParcels)(
    'verifies the parcel layer values and checks the acreage arithmetic',
    () => {
      const parcels = (
        JSON.parse(
          readFileSync(join(BUNDLE, 'sources/fresno-county/county-parcels.geojson'), 'utf8'),
        ) as { features: { properties: { OBJECTID: number; APN: string; Shape__Area: number } }[] }
      ).features.find((feature) => feature.properties.APN === '33210004')!.properties;
      const source = sourceFor(BUNDLE, 'county-parcels');
      const locator = `OBJECTID ${parcels.OBJECTID}`;
      const acres = String(Math.round((parcels.Shape__Area / 43_560) * 100) / 100);
      const support = supportWith([
        { fieldId: 'parcel.apn', value: ANCHOR, locator, source },
        { fieldId: 'parcel.gross_acres', value: acres, locator, source },
        {
          fieldId: 'parcel.boundary',
          value: `County parcel layer REGIONAL_PARCELS_VW, ${locator}, APN 33210004`,
          locator,
          source,
        },
      ]);
      const reader = sangerSavedRecordReader(BUNDLE);
      for (const fieldId of ['parcel.apn', 'parcel.gross_acres', 'parcel.boundary']) {
        expect(verify(fieldId, support, reader).verdict, fieldId).toBe('verified');
      }
      const wrongAcres = supportWith([
        { fieldId: 'parcel.gross_acres', value: '80', locator, source },
      ]);
      expect(verify('parcel.gross_acres', wrongAcres, reader).verdict).toBe('contradicted');
    },
  );
});

describe('PB-058: values the request supplied', () => {
  it('records a request-only value with its own basis, never verified', () => {
    const support = supportWith([
      { fieldId: 'parcel.state', value: 'CA', locator: 'subject.state', source: REQUEST_SOURCE },
    ]);
    const subject = verify('parcel.state', support, sangerSavedRecordReader(BUNDLE));
    expect(subject.verdict).toBe('unverifiable');
    const candidate = subject.candidates[0]!;
    expect(candidate.basis).toBe('request');
    expect(candidate.checks.map((check) => [check.checkId.split('#')[1], check.passed])).toEqual([
      ['request', true],
      ['request-only', false],
    ]);
    expect(candidate.checks[0]!.note).toContain("the request's own subject.state");
  });

  it('marks a claimed request value that the request does not hold as unsupported', () => {
    const support = supportWith([
      { fieldId: 'parcel.state', value: 'NV', locator: 'subject.state', source: REQUEST_SOURCE },
    ]);
    const subject = verify('parcel.state', support, null);
    expect(subject.verdict).toBe('unsupported');
    expect(subject.candidates[0]!.basis).toBe('request');
  });

  it('sets the request value aside when a saved record verifies the same value', () => {
    const cityLimits = sourceFor(BUNDLE, 'county-city-limits-33210004');
    const support = supportWith([
      {
        fieldId: 'parcel.county',
        value: 'Fresno County',
        locator: 'subject.county',
        source: REQUEST_SOURCE,
      },
      {
        fieldId: 'parcel.county',
        value: 'Fresno County',
        locator: 'resolver:sanger-saved-jurisdiction',
        source: cityLimits,
      },
    ]);
    const subject = verify('parcel.county', support, sangerSavedRecordReader(BUNDLE));
    expect(subject.verdict).toBe('verified');
    expect(subject.candidates.map((entry) => [entry.basis, entry.verdict])).toEqual([
      ['request', 'unverifiable'],
      ['saved-record', 'verified'],
    ]);
    expect(subject.notes.join(' ')).toContain("restates the request's own value");
    // The record's cross-validation accepts the set-aside request candidate.
    expect(validated(subject).counts.verified).toBe(1);
  });

  it('keeps the field unverifiable when the request and the record disagree', () => {
    const support = supportWith(
      [
        {
          fieldId: 'parcel.county',
          value: 'Kings County',
          locator: 'subject.county',
          source: REQUEST_SOURCE,
        },
        {
          fieldId: 'parcel.county',
          value: 'Fresno County',
          locator: 'resolver:sanger-saved-jurisdiction',
          source: sourceFor(BUNDLE, 'county-city-limits-33210004'),
        },
      ],
      { apn: ANCHOR, county: 'Kings County', state: 'CA' },
    );
    const subject = verify('parcel.county', support, sangerSavedRecordReader(BUNDLE));
    expect(subject.candidates.map((entry) => [entry.basis, entry.verdict])).toEqual([
      ['request', 'unverifiable'],
      ['saved-record', 'verified'],
    ]);
    // A verified record does not paper over a request that says something else.
    expect(subject.verdict).toBe('unverifiable');
  });
});

describe('PB-058: the Sanger dry run', () => {
  it('verifies the lookup values from saved records, and leaves the request-only state', async () => {
    const outputRoot = tempDir();
    const { record } = await runEvaluationCase({
      caseDir: BUNDLE,
      outputRoot,
      mode: 'dry-run',
      resolvers: sangerCaseResolvers(),
      config: SANGER_CASE_CONFIG,
      runDate: RUN_DATE,
      clock: () => new Date(`${RUN_DATE}T00:00:00.000Z`),
    });
    const anchor = record.tasks.find((task) => task.role === 'anchor')!;
    const runDir = join(outputRoot, 'sanger-run-01', record.runId);
    const verification = parseClaimVerificationRecord(
      JSON.parse(
        readFileSync(join(runDir, anchor.workspacePath!, anchor.verificationPath!), 'utf8'),
      ),
    );
    expect(verification.recordReader).toEqual({ name: 'sanger-saved-records', version: '1' });
    const byField = new Map(verification.subjects.map((subject) => [subject.subjectId, subject]));
    const fromRecords = [
      'land_use.base_zoning_code',
      'physical.flood_zone',
      'parcel.county',
      'jurisdiction.planning_agency',
      'jurisdiction.controlling_entity',
      ...(hasParcels ? ['parcel.apn', 'parcel.gross_acres', 'parcel.boundary'] : []),
    ];
    for (const fieldId of fromRecords) {
      const subject = byField.get(fieldId)!;
      expect(subject.verdict, fieldId).toBe('verified');
      expect(
        subject.candidates.some((entry) => entry.basis === 'saved-record'),
        fieldId,
      ).toBe(true);
    }
    const state = byField.get('parcel.state')!;
    expect(state.verdict).toBe('unverifiable');
    expect(state.candidates.map((entry) => entry.basis)).toEqual(['request']);
    // No lookup claim is left unverifiable for lack of a document.
    for (const subject of verification.subjects) {
      for (const candidate of subject.candidates) {
        if (candidate.basis === 'document-passage') continue;
        const notes = candidate.checks.map((check) => check.note ?? '').join(' ');
        expect(notes, subject.subjectId).not.toContain(
          'does not resolve to any confirmed document',
        );
      }
    }
    expect(anchor.verification!.note).toContain('Saved-record reader sanger-saved-records 1');
  }, 180_000);
});
