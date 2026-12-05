/**
 * PB-041 phase 1 tests. Credential-free: evidence enters through the real
 * PB-021 store, PB-038 verifies it against a real PB-020 extraction with a
 * stub support reviewer, and the judge is the offline fixture.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { appendEvidence } from '../../src/evidence/store.js';
import { InMemoryDiagnosticRecorder } from '../../src/orchestration/diagnostics.js';
import { readTaskCheckpoints } from '../../src/orchestration/checkpoints.js';
import { verifyTaskClaims, type PassageSupportReviewer } from '../../src/evidence/verify-claims.js';
import { extractWorkspaceDocuments } from '../../src/documents/extraction.js';
import { buildDocumentManifestFromDocuments } from '../../src/orchestration/document-manifest.js';
import { initializeStakeholderWorkspace } from '../../src/orchestration/stakeholder-workspace.js';
import { readTaskContext } from '../../src/orchestration/task-artifacts.js';
import {
  buildEntitlementAudit,
  readAuditReview,
  readEntitlementAudit,
  reviewAuditEvidence,
  reviewAuditWithJudge,
  type AuditJudge,
} from '../../src/orchestration/entitlement-audit.js';
import {
  AuditReview,
  EntitlementAudit,
  ProposedConclusion,
  type AuditConclusion,
} from '../../src/schemas/entitlement-audit.js';
import { documentRef, documentSourceId } from '../../src/schemas/document-research.js';
import type { SourceRecord } from '../../src/schemas/evidence.js';
import type { TypedValueMapping } from '../../src/schemas/verification.js';
import { tempRoots } from '../helpers/lead-fixtures.js';
// @ts-expect-error The fixture module is plain ESM with no type declarations.
import { fixtureAuditJudge } from '../../scripts/fixture-audit-judge.mjs';

const roots = tempRoots('pb041-');
afterEach(roots.cleanupRoots);

const ON = '2026-11-08';
const ZONING = 'land_use.base_zoning_code';
const APN = 'parcel.apn';
const PLAN = 'land_use.general_plan_designation';
const FLOOD = 'physical.flood_zone';
const NOTES = [
  'Parcel 0123-456-789 is zoned R-2 (Medium Density Residential).',
  'The situs address is 100 North Main Street, Example, CA 90000.',
  'Districts R-2 and R-4 appear in the municipal table; R-4 applies to the north half.',
];

interface Task {
  taskId: string;
  ws: string;
  bundle: string;
  /** The document lines the task was built from, for locator-backed claims. */
  notes: string[];
}

function buildTask(taskId: string, notes: string[] = NOTES): Task {
  const bundle = roots.newRoot();
  writeFileSync(join(bundle, 'notes.md'), notes.join('\n'), 'utf8');
  const documents = [{ id: 'notes', name: 'zoning notes', path: 'notes.md' }];
  const built = buildDocumentManifestFromDocuments({ taskId, documents }, bundle);
  if (!built.ok) throw new Error(JSON.stringify(built));
  const ws = initializeStakeholderWorkspace(
    {
      version: 1,
      taskId,
      objective: 'PB-041 audit test task',
      subject: {
        apn: '0123-456-789',
        address: '100 North Main Street, Example, CA 90000',
        jurisdiction: 'City of Example',
        county: 'Example County',
        state: 'CA',
      },
      projectContext: {},
      requestedFieldIds: [ZONING, APN, PLAN, FLOOD],
      existingFindings: [],
      documents,
    },
    built.manifest,
    roots.newRoot(),
  );
  if (!ws.ok) throw new Error(JSON.stringify(ws));
  return { taskId, ws: ws.workspacePath, bundle, notes };
}

function docSource(task: Task): SourceRecord {
  const entry = readTaskContext(task.ws, task.taskId).manifest.entries[0]!;
  return {
    sourceId: documentSourceId(task.taskId, 'notes'),
    citation: documentRef({ documentId: 'notes', sha256: entry.sha256! }),
    publisher: 'Stakeholder supplied document',
    authority: 'primary-document',
    retrievedOn: ON,
  };
}

const lookupSource = (id: string, overrides: Partial<SourceRecord> = {}): SourceRecord => ({
  sourceId: id,
  citation: `Synthetic ${id} (fictional)`,
  publisher: 'Example County Planning',
  authority: 'agency-database',
  jurisdiction: 'Example County',
  retrievedOn: ON,
  ...overrides,
});

interface Claim {
  id: string;
  fieldId: string;
  value: string;
  source: SourceRecord;
  line?: number;
  /** PB-057: a whole-passage quotation with no typed value is not a claim; a value claim says so. */
  derivation?: 'direct-source-quotation' | 'source-extracted-value';
}

function store(
  task: Task,
  claims: Claim[],
  conflicts: { id: string; fieldId: string; ids: string[] }[] = [],
) {
  const entry = readTaskContext(task.ws, task.taskId).manifest.entries[0]!;
  const ref = documentRef({ documentId: 'notes', sha256: entry.sha256! });
  appendEvidence(task.ws, {
    taskId: task.taskId,
    sources: [...new Map(claims.map((c) => [c.source.sourceId, c.source])).values()],
    evidence: claims.map((c) => ({
      evidenceId: c.id,
      subjectId: c.fieldId,
      fact: {
        factId: c.id,
        value: c.value,
        supportingPassage:
          c.line !== undefined ? task.notes[c.line - 1]! : `${c.value} (lookup record)`,
        ...(c.line !== undefined ? { supportingLocator: `${ref};line:${c.line}` } : {}),
        sourceId: c.source.sourceId,
        claimType: 'document-extract' as const,
        derivation: c.derivation ?? ('direct-source-quotation' as const),
      },
      confidence: 'medium' as const,
      confidenceRationale: 'test claim',
      recordedAt: ON,
    })),
    conflicts: conflicts.map((c) => ({
      conflictId: c.id,
      subjectId: c.fieldId,
      evidenceIds: c.ids,
      description: 'sources disagree',
      recordedAt: ON,
    })),
  });
}

const reviewer = (
  outcomes: Record<string, 'supports' | 'contradicts' | 'insufficient'> = {},
): PassageSupportReviewer => ({
  name: 'stub-reviewer',
  version: '1',
  reviewSupport: (r) => ({ outcome: outcomes[r.proposedValue] ?? 'supports', rationale: 'stub' }),
});

async function verify(
  task: Task,
  outcomes?: Record<string, 'supports' | 'contradicts' | 'insufficient'>,
  typedValueMappings: TypedValueMapping[] = [],
) {
  const extraction = await extractWorkspaceDocuments(task.ws, task.taskId, task.bundle);
  return verifyTaskClaims(task.ws, {
    taskId: task.taskId,
    extractionPath: extraction.relativePath,
    reviewer: reviewer(outcomes),
    verifiedOn: ON,
    ...(typedValueMappings.length > 0 ? { typedValueMappings } : {}),
  }).recordRelativePath;
}

/** The standard task: zoning and APN from the document, the general plan from a lookup source. */
async function standardTask(
  taskId: string,
  outcomes?: Record<string, 'supports' | 'contradicts' | 'insufficient'>,
) {
  const task = buildTask(taskId);
  const doc = docSource(task);
  store(task, [
    { id: 'ev-zoning', fieldId: ZONING, value: 'R-2', source: doc, line: 1 },
    { id: 'ev-apn', fieldId: APN, value: '0123-456-789', source: doc, line: 1 },
    {
      id: 'ev-plan',
      fieldId: PLAN,
      value: 'Medium Density Residential',
      source: lookupSource('src-plan'),
    },
  ]);
  return { task, verificationPath: await verify(task, outcomes) };
}

const audit = (task: Task, verificationPath: string, proposedConclusions?: ProposedConclusion[]) =>
  buildEntitlementAudit(task.ws, task.taskId, {
    verificationPath,
    auditedOn: ON,
    ...(proposedConclusions ? { proposedConclusions } : {}),
  });
const review = (task: Task, auditPath: string, extra = {}) =>
  reviewAuditEvidence(task.ws, task.taskId, { auditPath, reviewedOn: ON, ...extra });
const codes = (r: { review: AuditReview }) =>
  r.review.findings.map((f) => `${f.severity}:${f.code}`).sort();
const recommend = (
  fieldId: string,
  evidenceIds: string[],
  statement = 'An R-2 single-family project fits the zoning.',
): ProposedConclusion => ({
  section: 'recommendation',
  basis: 'flagged-judgment',
  statement,
  fieldIds: [fieldId],
  evidenceIds,
  judgmentNote: 'inferred from the zoning district; not an approval',
});

describe('PB-041: evidence sufficiency for every requested field', () => {
  it('grades each field and draws only rule-based conclusions', async () => {
    const { task, verificationPath } = await standardTask('pb041-grades');
    const { audit: a, relativePath, repeated } = audit(task, verificationPath);
    expect(repeated).toBe(false);
    expect(a.fields.map((f) => [f.fieldId, f.sufficiency])).toEqual([
      [ZONING, 'sufficient'],
      [APN, 'sufficient'],
      [PLAN, 'insufficient'],
      [FLOOD, 'no-evidence'],
    ]);
    expect(a.fields.find((f) => f.fieldId === PLAN)!.claimVerdict).toBe('unverifiable');
    const bySection = (s: string) => a.conclusions.filter((c) => c.section === s);
    expect(bySection('sufficiency').every((c) => c.basis === 'observed')).toBe(true);
    expect(bySection('sufficiency').map((c) => c.evidenceIds)).toEqual(
      expect.arrayContaining([['ev-zoning'], ['ev-apn']]),
    );
    expect(
      bySection('question')
        .map((c) => c.fieldIds[0])
        .sort(),
    ).toEqual([FLOOD, PLAN].sort());
    expect(bySection('limitation').map((c) => c.fieldIds[0])).toEqual([PLAN]);
    expect(
      a.conclusions.some((c) => ['approval-framing', 'path', 'recommendation'].includes(c.section)),
    ).toBe(false);
    expect(a.limitations.join(' ')).toMatch(/PB-039/);
    expect(a.limitations.join(' ')).toMatch(/No approval framing/);
    expect(readEntitlementAudit(task.ws, task.taskId, relativePath)).toEqual(a);
  });

  it('reproduces the same audit from the same inputs', async () => {
    const { task, verificationPath } = await standardTask('pb041-repeat');
    const first = audit(task, verificationPath);
    const again = audit(task, verificationPath);
    expect(again).toMatchObject({ relativePath: first.relativePath, repeated: true });
  });

  it('keeps every value of a conflicting field and chooses none', async () => {
    const task = buildTask('pb041-conflict');
    const doc = docSource(task);
    store(
      task,
      [
        { id: 'ev-r2', fieldId: ZONING, value: 'R-2', source: doc, line: 1 },
        { id: 'ev-r4', fieldId: ZONING, value: 'R-4', source: doc, line: 3 },
      ],
      [{ id: 'conflict-zoning', fieldId: ZONING, ids: ['ev-r2', 'ev-r4'] }],
    );
    const { audit: a } = audit(task, await verify(task));
    expect(a.fields[0]).toMatchObject({
      sufficiency: 'conflicting',
      conflictIds: ['conflict-zoning'],
    });
    const warning = a.conclusions.find((c) => c.section === 'warning')!;
    expect(warning).toMatchObject({ basis: 'deterministic', evidenceIds: ['ev-r2', 'ev-r4'] });
    expect(warning.statement).toMatch(/R-2 vs R-4.*none is chosen/);
  });

  it('refuses to audit a store that changed after verification', async () => {
    const { task, verificationPath } = await standardTask('pb041-stale');
    store(task, [
      { id: 'ev-late', fieldId: FLOOD, value: 'Zone X', source: lookupSource('src-late') },
    ]);
    expect(() => audit(task, verificationPath)).toThrow(/verify again/);
  });
});

describe('PB-056: statements stay bounded on live-run quotations', () => {
  // An adopted reading's evidence is a PB-029 quotation, so a live run stores
  // a whole quoted page as the fact value. A statement quoting it whole
  // overflows the schema cap and stopped the audit (PB-056). The quoted page
  // names the district, so a typed reading can be checked against it.
  const PAGE_UNIT =
    'the ordinance continues with district regulations, procedures, and conditions ' +
    'applying to every use allowed in the district. ';
  const LONG_QUOTE = `Agricultural zone development standards, adopted text for district R-2: ${PAGE_UNIT.repeat(30)}End of adopted text.`;
  const LONG_QUOTE_2 = `Agricultural zone development standards, amended text for district R-4: ${PAGE_UNIT.repeat(30)}End of amended text.`;

  it('states a verified page-length quotation by its typed value, not the quote', async () => {
    expect(LONG_QUOTE.length).toBeGreaterThan(2048);
    const task = buildTask('pb056-long-quote', [...NOTES, LONG_QUOTE]);
    const doc = docSource(task);
    store(task, [{ id: 'ev-long', fieldId: ZONING, value: LONG_QUOTE, source: doc, line: 4 }]);
    const verificationPath = await verify(task, undefined, [
      { evidenceId: 'ev-long', value: { kind: 'text', value: 'R-2' } },
    ]);
    const { audit: a } = audit(task, verificationPath);
    expect(a.fields[0]).toMatchObject({ fieldId: ZONING, sufficiency: 'sufficient' });
    const observed = a.conclusions.find((c) => c.section === 'sufficiency')!;
    expect(observed.statement).toBe('Base zoning code: R-2 (1 verified evidence item(s)).');
    expect(observed.evidenceIds).toEqual(['ev-long']);
  });

  it('falls back to a bounded head when no typed value was checked', async () => {
    const task = buildTask('pb056-long-head', [...NOTES, LONG_QUOTE]);
    const doc = docSource(task);
    // The whole line is the claimed value (PB-057: an untyped whole-passage quotation is not a claim).
    store(task, [
      {
        id: 'ev-long-head',
        fieldId: ZONING,
        value: LONG_QUOTE,
        source: doc,
        line: 4,
        derivation: 'source-extracted-value',
      },
    ]);
    const { audit: a } = audit(task, await verify(task));
    const observed = a.conclusions.find((c) => c.section === 'sufficiency')!;
    expect(observed.statement.length).toBeLessThanOrEqual(2048);
    expect(observed.statement.startsWith(`Base zoning code: ${LONG_QUOTE.slice(0, 159)}`)).toBe(
      true,
    );
    expect(observed.statement.endsWith('… (1 verified evidence item(s)).')).toBe(true);
    expect(observed.evidenceIds).toEqual(['ev-long-head']);
  });

  it('fits a conflict warning built from page-length quotations', async () => {
    expect(LONG_QUOTE_2.length).toBeGreaterThan(2048);
    const task = buildTask('pb056-long-conflict', [...NOTES, LONG_QUOTE, LONG_QUOTE_2]);
    const doc = docSource(task);
    store(
      task,
      [
        { id: 'ev-long-r2', fieldId: ZONING, value: LONG_QUOTE, source: doc, line: 4 },
        { id: 'ev-long-r4', fieldId: ZONING, value: LONG_QUOTE_2, source: doc, line: 5 },
      ],
      [{ id: 'conflict-long', fieldId: ZONING, ids: ['ev-long-r2', 'ev-long-r4'] }],
    );
    const { audit: a } = audit(task, await verify(task));
    expect(a.fields[0]).toMatchObject({ fieldId: ZONING, sufficiency: 'conflicting' });
    const warning = a.conclusions.find((c) => c.section === 'warning')!;
    expect(warning.statement.length).toBeLessThanOrEqual(2048);
    expect(warning.statement).toMatch(/ vs /);
    expect(warning.statement).toMatch(/Every value is kept; none is chosen\.$/);
    expect(warning.evidenceIds).toEqual(['ev-long-r2', 'ev-long-r4']);
  });

  it('keeps both sides of a conflict distinct when their readings render the same', async () => {
    // Two different pages, both verified with the same adopted reading R-2:
    // the sides are the stored values, so the warning must show both even
    // though their readings agree (PB-056 review).
    const amendedR2 = `Agricultural zone development standards, amended text for district R-2: ${PAGE_UNIT.repeat(30)}End of amended text.`;
    const task = buildTask('pb056-same-reading', [...NOTES, LONG_QUOTE, amendedR2]);
    const doc = docSource(task);
    store(
      task,
      [
        { id: 'ev-r2-adopted', fieldId: ZONING, value: LONG_QUOTE, source: doc, line: 4 },
        { id: 'ev-r2-amended', fieldId: ZONING, value: amendedR2, source: doc, line: 5 },
      ],
      [{ id: 'conflict-r2', fieldId: ZONING, ids: ['ev-r2-adopted', 'ev-r2-amended'] }],
    );
    const verificationPath = await verify(task, undefined, [
      { evidenceId: 'ev-r2-adopted', value: { kind: 'text', value: 'R-2' } },
      { evidenceId: 'ev-r2-amended', value: { kind: 'text', value: 'R-2' } },
    ]);
    const { audit: a } = audit(task, verificationPath);
    expect(a.fields[0]).toMatchObject({ fieldId: ZONING, sufficiency: 'conflicting' });
    const warning = a.conclusions.find((c) => c.section === 'warning')!;
    expect(warning.statement.length).toBeLessThanOrEqual(2048);
    expect(warning.statement).toMatch(/ vs /);
    expect(warning.statement).toContain('adopted text');
    expect(warning.statement).toContain('amended text');
    expect(warning.statement).toMatch(/Every value is kept; none is chosen\.$/);
  });

  it('counts the values a statement has no room to show', async () => {
    const task = buildTask('pb056-many-values');
    const longValues = Array.from(
      { length: 20 },
      (_, i) =>
        `District variant ${String(i + 1).padStart(2, '0')}: ${'a district standard of record '.repeat(12)}${i}`,
    );
    store(
      task,
      longValues.map((value, i) => ({
        id: `ev-variant-${String(i + 1).padStart(2, '0')}`,
        fieldId: ZONING,
        value,
        source: lookupSource(`src-variant-${String(i + 1).padStart(2, '0')}`),
      })),
      [
        {
          id: 'conflict-variants',
          fieldId: ZONING,
          ids: longValues.map((_, i) => `ev-variant-${String(i + 1).padStart(2, '0')}`),
        },
      ],
    );
    const { audit: a } = audit(task, await verify(task));
    expect(a.fields[0]).toMatchObject({ fieldId: ZONING, sufficiency: 'conflicting' });
    const warning = a.conclusions.find((c) => c.section === 'warning')!;
    expect(warning.statement.length).toBeLessThanOrEqual(2048);
    expect(warning.statement).toContain('more value(s) not shown');
    expect(warning.statement).toMatch(/Every value is kept; none is chosen\.$/);
  });

  it('bounds a parcel-mismatch detail that quotes a page-length value', async () => {
    const task = buildTask('pb056-long-apn', [...NOTES, LONG_QUOTE]);
    store(task, [
      { id: 'ev-long-apn', fieldId: APN, value: LONG_QUOTE, source: lookupSource('src-apn') },
    ]);
    const { relativePath } = audit(task, await verify(task));
    const r = review(task, relativePath);
    expect(r.review.verdict).toBe('escalate');
    const detail = r.review.findings.find((f) => f.code === 'parcel-identity-mismatch')!.detail;
    expect(detail.length).toBeLessThanOrEqual(2048);
    expect(detail).toContain('but the subject is 0123-456-789');
    expect(detail).toContain('…');
  });
});

describe('PB-041: conclusions are classified and linked', () => {
  it('rejects a judgment without a note, and a deterministic recommendation', () => {
    const base = { section: 'recommendation', fieldIds: [ZONING], statement: 'x' } as const;
    expect(ProposedConclusion.safeParse({ ...base, basis: 'flagged-judgment' }).success).toBe(
      false,
    );
    expect(ProposedConclusion.safeParse({ ...base, basis: 'deterministic' }).success).toBe(false);
    expect(ProposedConclusion.safeParse({ ...base, basis: 'observed' }).success).toBe(false);
    expect(ProposedConclusion.safeParse(recommend(ZONING, ['ev-zoning'])).success).toBe(true);
  });

  it('rejects a conclusion citing evidence from another field', async () => {
    const { task, verificationPath } = await standardTask('pb041-foreign');
    expect(() => audit(task, verificationPath, [recommend(ZONING, ['ev-apn'])])).toThrow(
      /not stored evidence for the conclusion's fields/,
    );
  });
});

describe('PB-041: read-only evidence verifier', () => {
  it('passes a clean audit, noting unknowns and missing evidence', async () => {
    const { task, verificationPath } = await standardTask('pb041-clean');
    const { relativePath } = audit(task, verificationPath, [recommend(ZONING, ['ev-zoning'])]);
    const r = review(task, relativePath);
    expect(r.review.verdict).toBe('pass');
    expect(codes(r)).toEqual(['note:missing-evidence', 'note:missing-evidence']);
    expect(r.review.corrections).toEqual([]);
    expect(readAuditReview(task.ws, task.taskId, r.relativePath)).toEqual(r.review);
  });

  it('sends back an observed conclusion resting on unverified evidence, and an unsupported recommendation', async () => {
    const { task, verificationPath } = await standardTask('pb041-unverified');
    const observed: ProposedConclusion = {
      section: 'sufficiency',
      basis: 'observed',
      statement: 'The general plan designation is Medium Density Residential.',
      fieldIds: [PLAN],
      evidenceIds: ['ev-plan'],
    };
    const { relativePath } = audit(task, verificationPath, [
      observed,
      recommend(PLAN, ['ev-plan']),
    ]);
    const r = review(task, relativePath);
    expect(r.review.verdict).toBe('redo');
    expect(codes(r)).toEqual(
      expect.arrayContaining(['redo:unverified-evidence-cited', 'redo:unsupported-recommendation']),
    );
    expect(r.review.corrections.map((c) => c.target)).toEqual(['synthesis', 'synthesis']);
  });

  it('sends a conclusion built on an unsupported claim back to research', async () => {
    const { task, verificationPath } = await standardTask('pb041-unsupported', {
      'R-2': 'insufficient',
    });
    const { relativePath } = audit(task, verificationPath, [recommend(ZONING, ['ev-zoning'])]);
    const r = review(task, relativePath);
    expect(codes(r)).toContain('redo:unsupported-claim');
    expect(r.review.corrections).toContainEqual(
      expect.objectContaining({ target: 'research', fieldId: ZONING }),
    );
  });

  it('sends back a conclusion that picks one side of a conflict', async () => {
    const task = buildTask('pb041-winner');
    const doc = docSource(task);
    store(
      task,
      [
        { id: 'ev-r2', fieldId: ZONING, value: 'R-2', source: doc, line: 1 },
        { id: 'ev-r4', fieldId: ZONING, value: 'R-4', source: doc, line: 3 },
      ],
      [{ id: 'conflict-zoning', fieldId: ZONING, ids: ['ev-r2', 'ev-r4'] }],
    );
    const { relativePath } = audit(task, await verify(task), [recommend(ZONING, ['ev-r2'])]);
    expect(codes(review(task, relativePath))).toContain('redo:picked-conflict-winner');
  });

  it('escalates evidence naming a different parcel', async () => {
    const task = buildTask('pb041-parcel');
    store(task, [
      { id: 'ev-other-apn', fieldId: APN, value: '0999-111-222', source: lookupSource('src-apn') },
    ]);
    const { relativePath } = audit(task, await verify(task));
    const r = review(task, relativePath);
    expect(r.review.verdict).toBe('escalate');
    expect(codes(r)).toContain('escalate:parcel-identity-mismatch');
  });

  it('escalates a source from another jurisdiction unless the caller names it as related', async () => {
    const task = buildTask('pb041-jurisdiction');
    store(task, [
      {
        id: 'ev-sanger',
        fieldId: PLAN,
        value: 'Low Density Residential',
        source: lookupSource('src-sanger', { jurisdiction: 'City of Sanger' }),
      },
    ]);
    const { relativePath } = audit(task, await verify(task));
    expect(codes(review(task, relativePath))).toContain('escalate:jurisdiction-mismatch');
    const related = review(task, relativePath, {
      relatedJurisdictions: [{ name: 'City of Sanger', reason: 'sphere-of-influence city' }],
    });
    expect(codes(related)).not.toContain('escalate:jurisdiction-mismatch');
  });

  // Code review fix: the subject's own county or city spelled differently is
  // not another jurisdiction; another county still is.
  it('does not escalate a source naming the subject county or city another way', async () => {
    for (const [i, name, escalated] of [
      [0, 'County of Example', false],
      [1, 'Example Co.', false],
      [2, 'example county, ca', false],
      [3, 'Example', false],
      [4, 'Exampleton County', true],
    ] as const) {
      const task = buildTask(`pb041-spelling-${i}`);
      store(task, [
        {
          id: `ev-spelling-${i}`,
          fieldId: PLAN,
          value: 'Low Density Residential',
          source: lookupSource(`src-spelling-${i}`, { jurisdiction: name }),
        },
      ]);
      const { relativePath } = audit(task, await verify(task));
      expect(
        codes(review(task, relativePath)).includes('escalate:jurisdiction-mismatch'),
        name,
      ).toBe(escalated);
    }
  });

  it('escalates an APN that differs only by a dropped leading zero', async () => {
    const task = buildTask('pb041-apn-zero');
    store(task, [
      { id: 'ev-apn-zero', fieldId: APN, value: '123-456-789', source: lookupSource('src-apn') },
    ]);
    const { relativePath } = audit(task, await verify(task));
    expect(codes(review(task, relativePath))).toContain('escalate:parcel-identity-mismatch');
  });

  it('never changes the evidence store or the verification record', async () => {
    const { task, verificationPath } = await standardTask('pb041-readonly');
    const { relativePath } = audit(task, verificationPath, [recommend(PLAN, ['ev-plan'])]);
    review(task, relativePath);
    // A second audit from the same verification still sees an unchanged store.
    expect(() => audit(task, verificationPath)).not.toThrow();
  });
});

describe('PB-041: legal and calibration judge', () => {
  async function judged(
    taskId: string,
    conclusions: ProposedConclusion[],
    judge: AuditJudge,
    extra = {},
  ) {
    const { task, verificationPath } = await standardTask(taskId);
    const { relativePath } = audit(task, verificationPath, conclusions);
    return reviewAuditWithJudge(task.ws, task.taskId, {
      auditPath: relativePath,
      reviewedOn: ON,
      judge,
      ...extra,
    });
  }

  it('passes sound conclusions and never sends deterministic ones', async () => {
    const seen: AuditConclusion[] = [];
    const base = fixtureAuditJudge({ mode: 'sound' }) as AuditJudge;
    const spy: AuditJudge = {
      ...base,
      reviewConclusion: (r) => (seen.push(r.conclusion), base.reviewConclusion(r)),
    };
    const r = await judged('pb041-judge-sound', [recommend(ZONING, ['ev-zoning'])], spy);
    expect(r.review).toMatchObject({ verdict: 'pass', reviewer: { kind: 'legal-judge' } });
    expect(seen.every((c) => c.basis !== 'deterministic')).toBe(true);
    expect(seen.map((c) => c.section)).toContain('recommendation');
  });

  it('sends back an observed statement that predicts an outcome', async () => {
    const predictive: ProposedConclusion = {
      section: 'sufficiency',
      basis: 'observed',
      statement: 'The R-2 zoning means the project will be approved.',
      fieldIds: [ZONING],
      evidenceIds: ['ev-zoning'],
    };
    const r = await judged(
      'pb041-judge-inference',
      [predictive],
      fixtureAuditJudge() as AuditJudge,
    );
    expect(codes(r)).toEqual(['redo:fact-inference-boundary']);
    expect(r.review.corrections[0]).toMatchObject({ target: 'synthesis', fieldId: ZONING });
  });

  it('escalates a judgment resting only on commercial or secondary sources', async () => {
    const task = buildTask('pb041-judge-authority');
    store(task, [
      {
        id: 'ev-commercial',
        fieldId: PLAN,
        value: 'Medium Density Residential',
        source: lookupSource('src-commercial', { authority: 'commercial-database' }),
      },
    ]);
    const { relativePath } = audit(task, await verify(task), [recommend(PLAN, ['ev-commercial'])]);
    const r = await reviewAuditWithJudge(task.ws, task.taskId, {
      auditPath: relativePath,
      reviewedOn: ON,
      judge: fixtureAuditJudge() as AuditJudge,
    });
    expect(codes(r)).toEqual(['escalate:authority-level']);
  });

  it('escalates a malformed answer, a failing judge, and conclusions over the limit', async () => {
    const c = [recommend(ZONING, ['ev-zoning'])];
    expect(
      codes(
        await judged('pb041-judge-bad', c, fixtureAuditJudge({ mode: 'malformed' }) as AuditJudge),
      ),
    ).toContain('escalate:judge-failed');
    const thrown = await judged(
      'pb041-judge-throws',
      c,
      fixtureAuditJudge({ mode: 'throws' }) as AuditJudge,
    );
    expect(thrown.review.findings[0]!.detail).toMatch(/timed out/);
    let calls = 0;
    const sound = fixtureAuditJudge({ mode: 'sound' }) as AuditJudge;
    const counting: AuditJudge = {
      ...sound,
      reviewConclusion: (r) => ((calls += 1), sound.reviewConclusion(r)),
    };
    const capped = await judged('pb041-judge-cap', c, counting, { maxConclusions: 1 });
    expect(calls).toBe(1);
    expect(capped.review.verdict).toBe('escalate');
    expect(capped.review.findings[0]!.detail).toMatch(/over the review limit of 1/);
  });
});

describe('PB-041: review records are structured and consistent', () => {
  const finding = {
    findingId: 'f1',
    code: 'unsupported-claim',
    fieldIds: [],
    conclusionIds: [],
    evidenceIds: [],
    detail: 'd',
  };
  const review = (verdict: string, severity: string, corrections: unknown[] = []) => ({
    formatVersion: 'audit-review-1',
    reviewId: 'r1',
    taskId: 't1',
    auditId: 'a1',
    reviewer: { kind: 'evidence-verifier', name: 'n', version: '1' },
    reviewedOn: ON,
    verdict,
    findings: [{ ...finding, severity }],
    corrections,
  });
  const correction = {
    correctionId: 'c1',
    findingId: 'f1',
    target: 'research',
    fieldId: ZONING,
    instruction: 'redo',
  };

  it('derives the verdict from the findings', () => {
    expect(AuditReview.safeParse(review('pass', 'redo', [correction])).success).toBe(false);
    expect(AuditReview.safeParse(review('redo', 'redo', [correction])).success).toBe(true);
    expect(AuditReview.safeParse(review('redo', 'escalate')).success).toBe(false);
  });

  it('requires a correction for every redo finding, and only for redo findings', () => {
    expect(AuditReview.safeParse(review('redo', 'redo')).success).toBe(false);
    expect(AuditReview.safeParse(review('escalate', 'escalate', [correction])).success).toBe(false);
  });

  it('rejects an audit whose sufficiency does not match its evidence', () => {
    const field = {
      fieldId: ZONING,
      claimVerdict: null,
      evidenceIds: [],
      verifiedEvidenceIds: [],
      conflictIds: [],
      reason: 'r',
    };
    const doc = (sufficiency: string) => ({
      formatVersion: 'entitlement-audit-1',
      auditId: 'a',
      taskId: 't',
      verificationId: 'v',
      verificationPath: 'verification/claim-x.json',
      verificationSha256: 'a'.repeat(64),
      auditedOn: ON,
      fields: [{ ...field, sufficiency }],
      conclusions: [],
      limitations: [],
    });
    expect(EntitlementAudit.safeParse(doc('no-evidence')).success).toBe(true);
    expect(EntitlementAudit.safeParse(doc('sufficient')).success).toBe(false);
  });

  it('checkpoints the review boundary after the judge spend and carries the run identity', async () => {
    const { task, verificationPath } = await standardTask('pb041-judge-ckpt');
    const { relativePath } = audit(task, verificationPath, [recommend(ZONING, ['ev-zoning'])]);
    const diagnostics = new InMemoryDiagnosticRecorder();
    const r = await reviewAuditWithJudge(task.ws, task.taskId, {
      auditPath: relativePath,
      reviewedOn: ON,
      judge: fixtureAuditJudge({ mode: 'sound' }) as AuditJudge,
      diagnostics,
      runId: 'run-ckpt',
    });
    expect(r.review.verdict).toBe('pass');
    const checkpoints = readTaskCheckpoints(task.ws, task.taskId);
    expect(checkpoints.map((c) => c.stage)).toEqual(['review-completed']);
    expect(checkpoints[0]!.completedStages).toEqual(['review-completed', 'verification-completed']);
    const published = diagnostics.all.find((e) => e.code === 'audit.checkpoint.published')!;
    expect(published.runId).toBe('run-ckpt');
    expect(diagnostics.all.some((e) => e.code === 'audit.review.started')).toBe(true);
    expect(diagnostics.all.some((e) => e.code === 'audit.review.completed')).toBe(true);
  });
});
