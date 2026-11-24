/**
 * PB-059 tests: standards.allowed_uses read from Table 2-2 by position. Each
 * list item is verified on its own by re-reading its cell from the hash-checked
 * PDF, so the record names any item that fails.
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
import { sangerSavedRecordReader, sangerUseTable } from '../../src/evaluation/sanger-resolvers.js';
import {
  useTableItem,
  useTableLocator,
  type LoadedUseTable,
} from '../../src/documents/use-table.js';
import type { EvidenceState } from '../../src/evidence/store.js';
import type { DocumentManifest } from '../../src/schemas/document-manifest.js';
import type { ProposedFact, SourceRecord } from '../../src/schemas/evidence.js';
import type { ResearchRequest } from '../../src/schemas/research-request.js';
import { parseClaimVerificationRecord } from '../../src/schemas/verification.js';
import { readAdoptedValue } from '../../src/evidence/finding-rules.js';

const BUNDLE = resolve('examples/evaluation/sanger-run-01');
const ORDINANCE_FILE = 'sources/fresno-county/fresno-county-zoning-ordinance-article-2.pdf';
const FIELD = 'standards.allowed_uses';
const AT = '2026-11-23T00:00:00.000Z';
const RUN_DATE = '2026-11-23';

const temporary: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'pb059-'));
  temporary.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of temporary) rmSync(dir, { recursive: true, force: true });
});

const ordinanceSha = (bundle: string): string =>
  (
    JSON.parse(readFileSync(join(bundle, 'sources.manifest.json'), 'utf8')) as {
      sources: { id: string; sha256: string }[];
    }
  ).sources.find((source) => source.id === 'county-zoning-ordinance-article-2')!.sha256;

const sourceCiting = (sha256: string): SourceRecord => ({
  sourceId: 'source-ordinance',
  citation: `document:doc-article-2;sha256:${sha256}`,
  publisher: 'County of Fresno',
  authority: 'municipal-code',
  retrievedOn: RUN_DATE,
});

function supportWith(claims: { value: string; locator: string }[], source: SourceRecord) {
  const facts: ProposedFact[] = claims.map((claim, index) => ({
    factId: `fact-${index}`,
    value: claim.value,
    supportingPassage: `Table cell ${claim.value}`,
    supportingLocator: claim.locator,
    sourceId: source.sourceId,
    claimType: 'regulatory-standard',
    derivation: 'source-extracted-value',
  }));
  const state = {
    taskId: 'pb059-task',
    assignments: [],
    sources: [source],
    facts,
    evidence: facts.map((fact, index) => ({
      evidenceId: `evidence-${index}`,
      subjectId: FIELD,
      fact,
      confidence: 'high',
      confidenceRationale: 'Test proposal.',
      recordedAt: AT,
    })),
    conflicts: [],
    packets: [],
    exportSources: [],
  } as EvidenceState;
  return {
    request: {
      taskId: 'pb059-task',
      requestedFieldIds: [FIELD],
      subject: { apn: '332-100-04', county: 'Fresno County', state: 'CA' },
    } as unknown as ResearchRequest,
    manifest: {} as DocumentManifest,
    state,
    documents: new Map(),
    locators: new Map(),
  } satisfies ClaimVerificationSupport;
}

const verify = (support: ClaimVerificationSupport, reader: SavedRecordReader | null) =>
  verifySubjectClaims(FIELD, support, {
    typedValueMappings: [],
    reviewer: null,
    recordReader: reader,
  });

let table: LoadedUseTable;
beforeAll(async () => {
  table = await sangerUseTable(BUNDLE);
}, 60_000);

const row = (use: string) => table.reading.rows.find((entry) => entry.use === use)!;
const claimFor = (use: string, column = 'AE') => ({
  value: useTableItem(row(use), column, table.spec) ?? `${use}: P (permitted use)`,
  locator: useTableLocator(table.spec, row(use), column),
});

describe('PB-059: verifying list items from Table 2-2', () => {
  it('verifies each item by re-reading its cell, with no reviewer', () => {
    const support = supportWith(
      [claimFor('Single-Family Dwelling'), claimFor('Crop Production')],
      sourceCiting(ordinanceSha(BUNDLE)),
    );
    const subject = verify(support, sangerSavedRecordReader(BUNDLE, table));
    expect(subject.verdict).toBe('verified');
    expect(subject.candidates.map((entry) => [entry.basis, entry.verdict])).toEqual([
      ['saved-record', 'verified'],
      ['saved-record', 'verified'],
    ]);
  });

  it('names the item whose code differs from the table', () => {
    const changed = {
      ...claimFor('Crop Production'),
      value: 'Crop Production: C (conditional use permit required)',
    };
    const support = supportWith(
      [claimFor('Single-Family Dwelling'), changed],
      sourceCiting(ordinanceSha(BUNDLE)),
    );
    const subject = verify(support, sangerSavedRecordReader(BUNDLE, table));
    expect(subject.verdict).toBe('contradicted');
    const failed = subject.candidates.filter((entry) => entry.verdict !== 'verified');
    expect(failed.map((entry) => entry.locator)).toEqual([changed.locator]);
    expect(failed[0]!.checks.at(-1)!.note).toMatch(/the record gives "Crop Production: P/);
  });

  it('does not verify a use the zone leaves blank', () => {
    const support = supportWith(
      [claimFor('Personal/RV Storage', 'AE')],
      sourceCiting(ordinanceSha(BUNDLE)),
    );
    const subject = verify(support, sangerSavedRecordReader(BUNDLE, table));
    expect(subject.verdict).toBe('unsupported');
    expect(subject.candidates[0]!.checks.at(-1)!.note).toMatch(/blank under AE/);
  });

  it('stays unverifiable without the table, or for a source that is not the saved ordinance', () => {
    const cited = supportWith([claimFor('Crop Production')], sourceCiting(ordinanceSha(BUNDLE)));
    expect(verify(cited, sangerSavedRecordReader(BUNDLE)).verdict).toBe('unverifiable');

    const other = supportWith([claimFor('Crop Production')], sourceCiting('f'.repeat(64)));
    const subject = verify(other, sangerSavedRecordReader(BUNDLE, table));
    expect(subject.verdict).toBe('unverifiable');
    expect(subject.candidates[0]!.basis).toBe('document-passage');
  });

  it('refuses the PDF once its bytes no longer match the manifest', () => {
    const copy = join(tempDir(), 'bundle');
    cpSync(BUNDLE, copy, { recursive: true });
    const path = join(copy, ORDINANCE_FILE);
    const bytes = readFileSync(path);
    bytes[bytes.length - 10] = bytes[bytes.length - 10]! ^ 0xff;
    writeFileSync(path, bytes);
    const support = supportWith([claimFor('Crop Production')], sourceCiting(ordinanceSha(copy)));
    const subject = verify(support, sangerSavedRecordReader(copy, table));
    expect(subject.verdict).toBe('unverifiable');
    expect(subject.candidates[0]!.checks[0]!.note).toMatch(
      /no longer matches its recorded SHA-256/,
    );
  });

  it('still refuses a model reading that is a sentence, not a list', () => {
    expect(
      readAdoptedValue(
        'list',
        'Table 2-2 indicates the uses allowed within each agricultural zone.',
      ),
    ).toEqual({ refused: 'the reading is not a JSON list of values' });
  });
});

describe('PB-059: the Sanger dry run', () => {
  it('answers allowed_uses as a list of AE uses, every item verified from the table', async () => {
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
    const field = anchor.fields.find((entry) => entry.fieldId === FIELD)!;
    expect(field.outcome).toBe('evidenced');
    expect(field.producers).toContain('PB-059');
    expect(anchor.stages.find((stage) => stage.card === 'PB-029')!.note).toContain(
      `${FIELD}: 100 uses read from TABLE 2-2, column AE`,
    );

    const runDir = join(outputRoot, 'sanger-run-01', record.runId);
    const result = JSON.parse(
      readFileSync(join(runDir, anchor.workspacePath!, anchor.resultPath!), 'utf8'),
    ) as {
      output: { dossierPatches: { facts: { fieldId: string; value?: { value: string[] } }[] }[] };
    };
    const finding = result.output.dossierPatches[0]!.facts.find((fact) => fact.fieldId === FIELD)!;
    expect(finding.value!.value).toContain('Single-Family Dwelling: P (permitted use)');
    expect(finding.value!.value).not.toContain('Low Barrier Navigation Center');

    const verification = parseClaimVerificationRecord(
      JSON.parse(
        readFileSync(join(runDir, anchor.workspacePath!, anchor.verificationPath!), 'utf8'),
      ),
    );
    const subject = verification.subjects.find((entry) => entry.subjectId === FIELD)!;
    const fromTable = subject.candidates.filter((entry) => entry.basis === 'saved-record');
    expect(fromTable).toHaveLength(100);
    expect(fromTable.every((entry) => entry.verdict === 'verified')).toBe(true);
  }, 180_000);
});
