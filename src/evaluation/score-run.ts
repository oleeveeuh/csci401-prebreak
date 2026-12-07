/**
 * PB-044 (phase 1): score one research run against an independent reference.
 *
 * The scores stay separate on purpose:
 *
 * - **Contract gate**: does the output pass the sponsor's contract? Reported
 *   as pass/fail with issues, and never folded into a quality score. A run
 *   whose shape is valid but breaks a cross-field rule is still scored.
 * - **Accuracy**: does the engine's answer agree with the reference?
 * - **Support**: does PB-038 verify the evidence the answer cites? Judged
 *   without looking at the reference, so a well-supported wrong answer and a
 *   correct unsupported one are both visible.
 * - **Coverage, citations, authority, uncertainty**: attempted and remaining
 *   fields, information the reference had that the run missed, citation
 *   coverage and accuracy, the authority mix of cited sources, and whether
 *   conflicts and explicit limitations were reported honestly.
 *
 * For each disagreement the scorer suggests one of the first-run categories
 * (scope, date, project assumption, source change, our error, possible
 * report error) only when a fixed rule can decide; a person makes the final
 * call through `classifications`.
 *
 * Read-only and deterministic: no clock, no network, no model.
 */
import { z } from 'zod';
import { readEvidenceStoreFromContext, type EvidenceState } from '../evidence/store.js';
import type { AuthorityClassification } from '../schemas/evidence.js';
import type { Finding, FindingValue } from '../schemas/finding.js';
import { parseOutput, ResearchOutput } from '../schemas/output.js';
import {
  RunReference,
  type DisagreementCategory,
  type DisagreementClassification,
  type ReferenceEntry,
  type ReferenceOutcome,
} from '../schemas/run-scoring.js';
import {
  parseClaimVerificationRecord,
  setAsideCandidates,
  type ClaimVerdict,
  type ClaimVerificationRecord,
} from '../schemas/verification.js';
import {
  describeError,
  readHashBoundArtifact,
  readTaskContext,
} from '../orchestration/task-artifacts.js';

// ─── Types ───────────────────────────────────────────────────────────────────

export type EngineStatus = Finding['status'] | 'remaining' | 'not-reported';

export type Accuracy =
  | 'agree'
  | 'disagree'
  /** The engine reported a conflict, and one candidate is the reference value. */
  | 'conflict-includes-reference'
  /** The reference has a value; the engine reported a limitation instead. */
  | 'missed'
  | 'not-attempted'
  | 'no-reference';

export type Support =
  | ClaimVerdict
  /** No verification record was supplied. */
  | 'not-checked'
  /** The finding asserts no value (a limitation status). */
  | 'not-applicable';

export type ClaimClass =
  | 'supported-and-correct'
  | 'supported-but-wrong'
  | 'supported-no-reference'
  | 'correct-but-uncited'
  | 'unsupported'
  | 'unverifiable'
  | 'support-not-checked'
  | 'not-a-claim';

export interface FieldScore {
  fieldId: string;
  requested: boolean;
  engine: { status: EngineStatus; values: FindingValue[]; sourceIds: string[] };
  reference: { outcome: ReferenceOutcome; values: FindingValue[]; locator: string } | null;
  accuracy: Accuracy;
  support: Support;
  claimClass: ClaimClass;
  citations: { cited: number; verified: number; authorities: AuthorityClassification[] };
  /** Set only for rows that differ from the reference. */
  suggestedCategory: DisagreementCategory | null;
  suggestionReason: string | null;
  classification: DisagreementClassification | null;
}

const ratio = (n: number, d: number) => (d === 0 ? null : n / d);

export type UncertaintyExpected = Partial<
  Record<ReferenceOutcome, { expected: number; matched: number }>
>;

export interface RunScorecard {
  caseId: string;
  fictionalReference: boolean;
  gate: { passed: boolean; issues: string[] };
  /** Null when the output's shape is too broken to read at all. */
  fields: FieldScore[] | null;
  scores: {
    coverage: {
      requested: number;
      attempted: number;
      remaining: number;
      notReported: number;
      attemptedRate: number | null;
    };
    recoverable: { count: number; fieldIds: string[] };
    accuracy: {
      compared: number;
      agree: number;
      disagree: number;
      conflictIncludesReference: number;
      agreementRate: number | null;
    };
    support: Record<Support, number>;
    claims: Record<ClaimClass, number>;
    citations: {
      valueClaims: number;
      citedClaims: number;
      coverage: number | null;
      citedSources: number;
      verifiedSources: number;
      accuracy: number | null;
      authorities: Partial<Record<AuthorityClassification, number>>;
    };
    uncertainty: {
      /** Per reference outcome: how many fields the reference marks so, and how many the run matched. */
      expected: UncertaintyExpected;
      /** How often the run itself reported each non-value status. */
      reported: Partial<Record<EngineStatus, number>>;
    };
  } | null;
  /** Classifications naming a field that has no disagreement. */
  unusedClassifications: string[];
}

export interface ScoreRunInput {
  requestedFieldIds: readonly string[];
  /** The raw output; the contract gate parses it. */
  output: unknown;
  reference: RunReference;
  /** The evidence store the run produced, for citation authority and support. */
  state?: EvidenceState;
  /** PB-038's record for that store; without it, support is `not-checked`. */
  verification?: ClaimVerificationRecord;
  classifications?: DisagreementClassification[];
  /**
   * Relative tolerance for numbers and ranges. Default 0.01 (1%). Counts and
   * years (EXACT_NUMBER_FIELDS) must be equal.
   */
  numberTolerance?: number;
  /** Distance within which two locations agree. Default 100 m. */
  locationToleranceMeters?: number;
}

// ─── Value comparison ────────────────────────────────────────────────────────

const norm = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();
const near = (a: number, b: number, tol: number) =>
  a === b || Math.abs(a - b) <= tol * Math.max(Math.abs(a), Math.abs(b));

/**
 * Number fields that are counts or years: 100 units and 101 units, or 2023
 * and 2024, are different answers, not 1% apart (code review fix).
 */
export const EXACT_NUMBER_FIELDS: ReadonlySet<string> = new Set([
  'assessment.year',
  'standards.max_units',
  'standards.max_stories',
  'land_use.housing_element_capacity',
]);

/** Default distance within which two locations agree. */
export const DEFAULT_LOCATION_TOLERANCE_M = 100;

const EARTH_RADIUS_M = 6_371_008.8;

/** Great-circle distance in meters (haversine). */
export function metersBetween(
  a: { lat: number; lon: number },
  b: { lat: number; lon: number },
): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

export interface AgreementOptions {
  /** Numbers and ranges must be equal (counts and years). */
  exact?: boolean;
  /** Distance within which two locations agree; default 100 m. */
  locationToleranceMeters?: number;
}

/**
 * Whether two typed values agree, ignoring case and spacing in text. Numbers
 * and ranges agree within a relative tolerance (exactly, for counts);
 * locations agree within a distance. A relative tolerance on degrees let
 * points about 110 km apart agree at California's longitudes (code review
 * fix).
 */
export function valuesAgree(
  a: FindingValue,
  b: FindingValue,
  tolerance = 0.01,
  options: AgreementOptions = {},
): boolean {
  if (a.kind !== b.kind) return false;
  const numbersAgree = (x: number, y: number) =>
    options.exact === true ? x === y : near(x, y, tolerance);
  switch (a.kind) {
    case 'text':
      return norm(a.value) === norm((b as typeof a).value);
    case 'number':
      return numbersAgree(a.value, (b as typeof a).value);
    case 'boolean':
    case 'date':
      return a.value === (b as typeof a).value;
    case 'list': {
      const x = new Set(a.value.map(norm));
      const y = new Set((b as typeof a).value.map(norm));
      return x.size === y.size && [...x].every((v) => y.has(v));
    }
    case 'range': {
      const o = (b as typeof a).value;
      return numbersAgree(a.value.min, o.min) && numbersAgree(a.value.max, o.max);
    }
    case 'location': {
      const o = (b as typeof a).value;
      return (
        metersBetween(a.value, o) <=
        (options.locationToleranceMeters ?? DEFAULT_LOCATION_TOLERANCE_M)
      );
    }
  }
}

// ─── Scoring ─────────────────────────────────────────────────────────────────

const VALUE_STATUSES = new Set<EngineStatus>(['evidenced', 'derived', 'conflicting']);
const LIMITATION_STATUSES = new Set<EngineStatus>([
  'not-found',
  'unavailable',
  'not-applicable',
  'requires-document',
]);

function gateOf(output: unknown): { gate: RunScorecard['gate']; readable: ResearchOutput | null } {
  try {
    return { gate: { passed: true, issues: [] }, readable: parseOutput(output) };
  } catch (error) {
    const issues =
      error instanceof z.ZodError
        ? error.issues.map((i) => `${i.path.join('.')}: ${i.message}`)
        : [describeError(error)];
    // Shape valid but a cross-field rule broken: still readable, still scored.
    const shape = ResearchOutput.safeParse(output);
    return { gate: { passed: false, issues }, readable: shape.success ? shape.data : null };
  }
}

function accuracyOf(
  status: EngineStatus,
  values: FindingValue[],
  ref: ReferenceEntry | undefined,
  tol: number,
  agreement: AgreementOptions,
): Accuracy {
  if (ref === undefined || ref.outcome === 'not-addressed') return 'no-reference';
  if (status === 'remaining' || status === 'not-reported') return 'not-attempted';
  const matches = (v: FindingValue) => ref.values.some((r) => valuesAgree(v, r, tol, agreement));
  if (ref.outcome === 'value') {
    if (status === 'conflicting')
      return values.some(matches) ? 'conflict-includes-reference' : 'disagree';
    if (VALUE_STATUSES.has(status)) return values.some(matches) ? 'agree' : 'disagree';
    return 'missed';
  }
  if (ref.outcome === 'conflicting') {
    if (status === 'conflicting')
      return ref.values.every((r) => values.some((v) => valuesAgree(v, r, tol, agreement)))
        ? 'agree'
        : 'disagree';
    if (VALUE_STATUSES.has(status)) return 'disagree';
    return 'missed';
  }
  return status === ref.outcome ? 'agree' : 'disagree';
}

/**
 * Evidence the verification set aside with a superseded packet: a packet
 * the record names superseded (a Lead retry replaced it) and its facts'
 * evidence, by the rule verification applied (PB-038's
 * `setAsideSuperseded`): only while another packet for the field remains.
 * That evidence was never verified, and the adopted packet does not rest
 * on it, so it does not count toward the field's support.
 */
function supersededEvidenceIds(
  state: EvidenceState,
  verification: ClaimVerificationRecord,
): Set<string> {
  const named = new Set(verification.supersededPacketIds ?? []);
  const ids = new Set<string>();
  if (named.size === 0) return ids;
  for (const fieldId of new Set(state.packets.map((p) => p.catalogRowId))) {
    if (fieldId === undefined) continue;
    const forField = state.packets.filter((p) => p.catalogRowId === fieldId);
    const setAside = forField.filter((p) => named.has(p.packetId));
    if (setAside.length === 0 || setAside.length === forField.length) continue;
    const facts = new Set(setAside.flatMap((p) => p.proposedFacts.map((f) => f.factId)));
    for (const e of state.evidence)
      if (e.subjectId === fieldId && facts.has(e.fact.factId)) ids.add(e.evidenceId);
  }
  return ids;
}

/** PB-038 verdicts for one field's evidence from one source, leaving out
 * evidence set aside with a superseded packet. */
function verdictsFor(
  fieldId: string,
  sourceId: string,
  state: EvidenceState,
  verdicts: ReadonlyMap<string, ClaimVerdict>,
  setAside: ReadonlySet<string>,
): ClaimVerdict[] {
  return state.evidence
    .filter(
      (e) => e.subjectId === fieldId && e.fact.sourceId === sourceId && !setAside.has(e.evidenceId),
    )
    .map((e) => verdicts.get(e.evidenceId) ?? 'unverifiable');
}

/**
 * A field's support from its cited evidence's verdicts: the worst verdict
 * wins over `verified`, so one contradicted or unsupported claim is not
 * hidden by another that verified. `unverifiable` is the absence of a
 * check, not a finding against the value, so `verified` outranks it.
 */
function supportOf(all: ClaimVerdict[]): ClaimVerdict {
  for (const v of ['contradicted', 'unsupported', 'verified'] as const)
    if (all.includes(v)) return v;
  return 'unverifiable';
}

function claimClassOf(
  status: EngineStatus,
  accuracy: Accuracy,
  support: Support,
  cited: number,
): ClaimClass {
  if (!VALUE_STATUSES.has(status)) return 'not-a-claim';
  if (support === 'not-checked') return 'support-not-checked';
  if (support === 'unsupported' || support === 'contradicted') return 'unsupported';
  const correct = accuracy === 'agree' || accuracy === 'conflict-includes-reference';
  if (support === 'verified') {
    if (correct) return 'supported-and-correct';
    if (accuracy === 'disagree') return 'supported-but-wrong';
    return 'supported-no-reference';
  }
  if (cited === 0) return correct ? 'correct-but-uncited' : 'unsupported';
  return 'unverifiable';
}

const DIFFERS = new Set<Accuracy>(['disagree', 'missed', 'conflict-includes-reference']);

/**
 * Rows a person classifies: real disagreements, plus fields the reference
 * speaks to that the run never attempted (a scope or coverage difference).
 */
const needsClassification = (accuracy: Accuracy, reference: { outcome: ReferenceOutcome } | null) =>
  DIFFERS.has(accuracy) || (accuracy === 'not-attempted' && reference !== null);

function suggest(
  row: Omit<FieldScore, 'suggestedCategory' | 'suggestionReason' | 'classification'>,
  state: EvidenceState | undefined,
  referenceAsOf: string,
): { category: DisagreementCategory | null; reason: string | null } {
  if (!needsClassification(row.accuracy, row.reference)) return { category: null, reason: null };
  if (!row.requested)
    return { category: 'scope', reason: 'the field was not requested in this run' };
  if (row.accuracy === 'not-attempted')
    return { category: null, reason: 'requested, but no stage produced it; needs a person' };
  if (row.support === 'unsupported' || row.support === 'contradicted')
    return { category: 'our-error', reason: `PB-038 found the cited evidence ${row.support}` };
  const newer = (state?.sources ?? [])
    .filter((s) => row.engine.sourceIds.includes(s.sourceId))
    .map((s) => s.asOf ?? s.publishedOn)
    .filter((d): d is string => d !== undefined && d > referenceAsOf)
    .sort();
  if (newer.length > 0)
    return {
      category: 'date',
      reason: `a cited source is dated ${newer[newer.length - 1]}, after the reference (${referenceAsOf})`,
    };
  if (row.support === 'verified' && row.accuracy === 'disagree')
    return {
      category: 'possible-report-error',
      reason: 'the run’s value is verified against its cited source and still disagrees',
    };
  return { category: null, reason: 'no rule decides; needs a person' };
}

/** Score one run. Pure: everything it reads is passed in. */
export function scoreRun(input: ScoreRunInput): RunScorecard {
  const reference = RunReference.parse(input.reference);
  const tol = input.numberTolerance ?? 0.01;
  const { gate, readable } = gateOf(input.output);
  const base = { caseId: reference.caseId, fictionalReference: reference.fictional, gate };
  if (readable === null) return { ...base, fields: null, scores: null, unusedClassifications: [] };

  const findings = new Map<string, Finding>();
  for (const patch of readable.dossierPatches)
    for (const f of patch.facts) findings.set(f.fieldId, f);
  const remaining = new Set(readable.remainingFieldIds);
  const requested = new Set(input.requestedFieldIds);
  const refs = new Map(reference.entries.map((e) => [e.fieldId, e]));
  const verdicts = new Map<string, ClaimVerdict>();
  // A candidate that does not set its subject's verdict (a quotation that
  // states no value, or an unverified request basis beside a verified fact)
  // does not set the field's support either.
  for (const s of input.verification?.subjects ?? []) {
    const aside = setAsideCandidates(s);
    for (const c of s.candidates)
      if (c.evidenceId && !aside.has(c)) verdicts.set(c.evidenceId, c.verdict);
  }
  const sources = new Map((input.state?.sources ?? []).map((s) => [s.sourceId, s]));
  const classified = new Map((input.classifications ?? []).map((c) => [c.fieldId, c]));
  const checked = input.state !== undefined && input.verification !== undefined;
  const setAside = checked
    ? supersededEvidenceIds(input.state!, input.verification!)
    : new Set<string>();

  const fieldIds = [
    ...new Set([...input.requestedFieldIds, ...reference.entries.map((e) => e.fieldId)]),
  ];
  const fields: FieldScore[] = fieldIds.map((fieldId) => {
    const f = findings.get(fieldId);
    const status: EngineStatus =
      f?.status ?? (remaining.has(fieldId) ? 'remaining' : 'not-reported');
    const values: FindingValue[] = f
      ? [
          ...(f.status === 'evidenced' || f.status === 'derived' ? [f.value] : []),
          ...f.candidates.map((c) => c.value),
        ]
      : [];
    const sourceIds = f?.sourceIds ?? [];
    const ref = refs.get(fieldId);
    const accuracy = accuracyOf(status, values, ref, tol, {
      exact: EXACT_NUMBER_FIELDS.has(fieldId),
      ...(input.locationToleranceMeters !== undefined
        ? { locationToleranceMeters: input.locationToleranceMeters }
        : {}),
    });
    const perSource = checked
      ? sourceIds.map((id) => verdictsFor(fieldId, id, input.state!, verdicts, setAside))
      : [];
    const support: Support = !VALUE_STATUSES.has(status)
      ? 'not-applicable'
      : !checked
        ? 'not-checked'
        : supportOf(perSource.flat());
    const row = {
      fieldId,
      requested: requested.has(fieldId),
      engine: { status, values, sourceIds },
      reference: ref
        ? { outcome: ref.outcome, values: ref.values, locator: ref.referenceLocator }
        : null,
      accuracy,
      support,
      claimClass: claimClassOf(status, accuracy, support, sourceIds.length),
      citations: {
        cited: sourceIds.length,
        verified: perSource.filter((v) => v.includes('verified')).length,
        authorities: sourceIds
          .map((id) => sources.get(id)?.authority)
          .filter((a): a is AuthorityClassification => a !== undefined),
      },
    };
    const s = suggest(row, input.state, reference.referenceAsOf);
    const classification = needsClassification(accuracy, row.reference)
      ? (classified.get(fieldId) ?? null)
      : null;
    return { ...row, suggestedCategory: s.category, suggestionReason: s.reason, classification };
  });

  const count = <K extends string>(keys: readonly K[], pick: (f: FieldScore) => K) =>
    Object.fromEntries(keys.map((k) => [k, fields.filter((f) => pick(f) === k).length])) as Record<
      K,
      number
    >;
  const req = fields.filter((f) => f.requested);
  const attempted = req.filter(
    (f) => f.engine.status !== 'remaining' && f.engine.status !== 'not-reported',
  );
  const compared = fields.filter(
    (f) =>
      ['agree', 'disagree', 'conflict-includes-reference'].includes(f.accuracy) &&
      VALUE_STATUSES.has(f.engine.status),
  );
  const valueClaims = fields.filter((f) => VALUE_STATUSES.has(f.engine.status));
  const authorities: Partial<Record<AuthorityClassification, number>> = {};
  for (const f of valueClaims)
    for (const a of f.citations.authorities) authorities[a] = (authorities[a] ?? 0) + 1;
  const citedSources = valueClaims.reduce((n, f) => n + f.citations.cited, 0);
  const verifiedSources = valueClaims.reduce((n, f) => n + f.citations.verified, 0);
  const recoverable = fields.filter(
    (f) =>
      (f.reference?.outcome === 'value' || f.reference?.outcome === 'conflicting') &&
      (f.accuracy === 'missed' || f.accuracy === 'not-attempted'),
  );
  const expected: UncertaintyExpected = {};
  for (const outcome of [
    'conflicting',
    'not-found',
    'unavailable',
    'requires-document',
    'not-applicable',
  ] as const) {
    const rows = fields.filter((f) => f.reference?.outcome === outcome);
    if (rows.length > 0)
      expected[outcome] = {
        expected: rows.length,
        matched: rows.filter((f) => f.accuracy === 'agree').length,
      };
  }
  const reported: Partial<Record<EngineStatus, number>> = {};
  for (const f of fields)
    if (f.engine.status === 'conflicting' || LIMITATION_STATUSES.has(f.engine.status))
      reported[f.engine.status] = (reported[f.engine.status] ?? 0) + 1;

  const differing = new Set(
    fields.filter((f) => needsClassification(f.accuracy, f.reference)).map((f) => f.fieldId),
  );
  return {
    ...base,
    fields,
    scores: {
      coverage: {
        requested: req.length,
        attempted: attempted.length,
        remaining: req.filter((f) => f.engine.status === 'remaining').length,
        notReported: req.filter((f) => f.engine.status === 'not-reported').length,
        attemptedRate: ratio(attempted.length, req.length),
      },
      recoverable: { count: recoverable.length, fieldIds: recoverable.map((f) => f.fieldId) },
      accuracy: {
        compared: compared.length,
        agree: compared.filter((f) => f.accuracy === 'agree').length,
        disagree: compared.filter((f) => f.accuracy === 'disagree').length,
        conflictIncludesReference: compared.filter(
          (f) => f.accuracy === 'conflict-includes-reference',
        ).length,
        agreementRate: ratio(
          compared.filter((f) => f.accuracy === 'agree').length,
          compared.length,
        ),
      },
      support: count(
        [
          'verified',
          'unsupported',
          'contradicted',
          'unverifiable',
          'not-checked',
          'not-applicable',
        ] as const,
        (f) => f.support,
      ),
      claims: count(
        [
          'supported-and-correct',
          'supported-but-wrong',
          'supported-no-reference',
          'correct-but-uncited',
          'unsupported',
          'unverifiable',
          'support-not-checked',
          'not-a-claim',
        ] as const,
        (f) => f.claimClass,
      ),
      citations: {
        valueClaims: valueClaims.length,
        citedClaims: valueClaims.filter((f) => f.citations.cited > 0).length,
        coverage: ratio(
          valueClaims.filter((f) => f.citations.cited > 0).length,
          valueClaims.length,
        ),
        citedSources,
        verifiedSources,
        accuracy: checked ? ratio(verifiedSources, citedSources) : null,
        authorities,
      },
      uncertainty: { expected, reported },
    },
    unusedClassifications: [...classified.keys()].filter((id) => !differing.has(id)).sort(),
  };
}

// ─── Loading a saved run ─────────────────────────────────────────────────────

const RESULT_PATH = /^output\/research-result-([a-f0-9]{64})\.json$/;
const VERIFICATION_PATH = /^verification\/claim-([a-f0-9]{64})\.json$/;

export interface SavedRunScoringOptions {
  /** `output/research-result-<sha256>.json` in the run's workspace. */
  resultPath: string;
  reference: RunReference;
  /** PB-038 record for the run's store; omit to score without support. */
  verificationPath?: string;
  classifications?: DisagreementClassification[];
  numberTolerance?: number;
}

/**
 * Score a run saved in a stakeholder workspace. Reads the result snapshot's
 * hash-checked bytes directly (not through the contract-enforcing reader),
 * so a contract failure is reported by the gate instead of thrown.
 */
export function scoreSavedRun(
  workspacePath: string,
  taskId: string,
  options: SavedRunScoringOptions,
): RunScorecard {
  const context = readTaskContext(workspacePath, taskId);
  const snapshot = readHashBoundArtifact(
    context.root,
    options.resultPath,
    RESULT_PATH,
    z.looseObject({ taskId: z.string(), output: z.unknown() }),
  );
  if (snapshot.taskId !== taskId) throw new Error('result snapshot belongs to another task');
  const state = readEvidenceStoreFromContext(context, taskId);
  let verification: ClaimVerificationRecord | undefined;
  if (options.verificationPath !== undefined) {
    verification = parseClaimVerificationRecord(
      readHashBoundArtifact(context.root, options.verificationPath, VERIFICATION_PATH, z.unknown()),
    );
    if (verification.taskId !== taskId)
      throw new Error('verification record belongs to another task');
  }
  return scoreRun({
    requestedFieldIds: context.request.requestedFieldIds,
    output: snapshot.output,
    reference: options.reference,
    state,
    ...(verification ? { verification } : {}),
    ...(options.classifications ? { classifications: options.classifications } : {}),
    ...(options.numberTolerance !== undefined ? { numberTolerance: options.numberTolerance } : {}),
  });
}

// ─── Comparison table ────────────────────────────────────────────────────────

function show(values: FindingValue[]): string {
  const one = (v: FindingValue) =>
    v.kind === 'list'
      ? v.value.join(', ')
      : v.kind === 'range'
        ? `${v.value.min}–${v.value.max}`
        : v.kind === 'location'
          ? `${v.value.lat}, ${v.value.lon}`
          : String(v.value);
  const text = values.map(one).join(' vs ');
  return (text.length > 80 ? `${text.slice(0, 77)}…` : text).replace(/\|/g, '\\|');
}

/** The scorecard's headline scores, one line each (the score-run CLIs print these). */
export function renderScorecardSummary(card: RunScorecard): string[] {
  const pct = (r: number | null) => (r === null ? 'n/a' : `${Math.round(r * 100)}%`);
  const lines = [
    `Contract gate: ${card.gate.passed ? 'passed' : `FAILED\n  - ${card.gate.issues.join('\n  - ')}`}`,
  ];
  if (card.scores) {
    const s = card.scores;
    const nonzero = (
      o: Record<string, number | { expected: number; matched: number } | undefined>,
    ) =>
      Object.entries(o)
        .filter(([, n]) => n !== undefined && (typeof n === 'number' ? n > 0 : true))
        .map(([k, n]) => `${k} ${typeof n === 'number' ? n : `${n!.matched}/${n!.expected}`}`)
        .join(', ') || 'none';
    lines.push(
      `Coverage: ${s.coverage.attempted}/${s.coverage.requested} requested fields attempted (${pct(s.coverage.attemptedRate)}), ${s.coverage.remaining} remaining`,
      `Accuracy: ${s.accuracy.agree}/${s.accuracy.compared} compared values agree (${pct(s.accuracy.agreementRate)}); ${s.accuracy.conflictIncludesReference} conflict(s) include the reference value`,
      `Recoverable: ${s.recoverable.count} field(s) the reference answers that the run did not`,
      `Citations: ${s.citations.citedClaims}/${s.citations.valueClaims} value claims cite a source (${pct(s.citations.coverage)}); verified sources ${pct(s.citations.accuracy)}`,
      `Support: ${nonzero(s.support)}`,
      `Claims: ${nonzero(s.claims)}`,
      `Authority of cited sources: ${nonzero(s.citations.authorities)}`,
      `Reference limitations matched: ${nonzero(s.uncertainty.expected)}`,
    );
  }
  if (card.unusedClassifications.length)
    lines.push(
      `Unused classifications (no disagreement): ${card.unusedClassifications.join(', ')}`,
    );
  return lines;
}

/** Ian's first-run table: one row per referenced field, disagreements first. */
export function renderComparisonTable(card: RunScorecard): string {
  if (card.fields === null)
    return `Contract gate failed and the output could not be read:\n\n- ${card.gate.issues.join('\n- ')}\n`;
  const order: Accuracy[] = [
    'disagree',
    'missed',
    'conflict-includes-reference',
    'not-attempted',
    'agree',
    'no-reference',
  ];
  // A comparison needs both sides: fields the reference does not cover are counted, not listed.
  const unreferenced = card.fields.filter((f) => f.reference === null).length;
  const rows = card.fields
    .filter((f) => f.reference !== null)
    .sort(
      (a, b) =>
        order.indexOf(a.accuracy) - order.indexOf(b.accuracy) || (a.fieldId < b.fieldId ? -1 : 1),
    );
  const lines = [
    '| Field | Our run | Reference | Result | Support | Category |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows.map((f) => {
      const ours =
        VALUE_STATUSES.has(f.engine.status) && f.engine.status !== 'conflicting'
          ? show(f.engine.values)
          : `${f.engine.status}${f.engine.values.length ? `: ${show(f.engine.values)}` : ''}`;
      const ref =
        f.reference === null
          ? '—'
          : f.reference.outcome === 'value'
            ? show(f.reference.values)
            : `${f.reference.outcome}${f.reference.values.length ? `: ${show(f.reference.values)}` : ''}`;
      const category = f.classification
        ? `**${f.classification.category}** (${f.classification.note.replace(/\|/g, '\\|')})`
        : f.suggestedCategory
          ? `suggested: ${f.suggestedCategory}`
          : needsClassification(f.accuracy, f.reference)
            ? 'to classify'
            : '';
      return `| \`${f.fieldId}\` | ${ours} | ${ref} | ${f.accuracy} | ${f.support} | ${category} |`;
    }),
  ];
  const tail =
    unreferenced > 0
      ? `\n${unreferenced} other field(s) have no reference entry and are not compared.\n`
      : '';
  return `${lines.join('\n')}\n${tail}`;
}
