/**
 * PB-040: field-coverage completion helpers and assemblage max-units derivation.
 *
 * checkFieldCoverage validates that every record in a FieldCoverage is in a
 * terminal state (completed or remaining) and that every fieldId appears in
 * the caller's requestedFieldIds. It does NOT verify that qualifying evidence
 * was produced for completed fields — it proves only that a findingStatus is
 * present (checklist item 1 is PARTIAL by design; evidence quality is PB-038's
 * job).
 *
 * finalizeFieldCoverage is a convenience wrapper: it reads the workspace's
 * coverage, moves every unfinished field to remaining, and writes the result
 * back atomically.
 *
 * readDensityFromEvidence reads the first non-conflicting standards.max_density
 * evidence item with a compatible unit. deriveAssemblageMaxUnits combines
 * assemblage acreage (via readAssemblageAcres) and density to compute and
 * ingest a standards.max_units calculated-quantity fact.
 *
 * Source attribution (Amendment 1, condition 2): ProposedFact.sourceId is a
 * singular Id. The derived standards.max_units fact cites the density
 * standard's source (the governing authority for the unit count), not the
 * assessor record. Acreage source IDs flow through Finding.Derived.sourceIds
 * when the caller (PB-043) builds the DossierPatch.
 *
 * Checklist item 6 PARTIAL: ProposedFact / EvidenceItem / EvidenceBatch carry
 * no inputFactIds, assumptions, or version fields. The derivation inputs are
 * returned to the caller as inputFieldIds for use in Finding.Derived but are
 * not persisted in the evidence store by this function.
 *
 * NOTE (Amendment 6): no numeric standards.max_density evidence is produced by
 * any stage as of this writing (Table 2-3 field mapping is open in PB-033).
 * A real run will return indeterminate('no-evidence') until that mapping ships.
 */
import {
  coverageFieldLists,
  markUnfinishedRemaining,
  readFieldCoverage,
  saveFieldCoverage,
} from './field-coverage.js';
import { ingestResearchBatch } from './packet-ingestion.js';
import { readEvidenceStore, evidenceRecordId } from '../evidence/store.js';
import {
  readAssemblageAcres,
  calcMaxUnitsRatio,
  ACREAGE_CALC_VERSION,
} from '../calculations/acreage.js';
import type { FieldCoverage } from '../schemas/field-coverage.js';
import type { EvidenceItem, ProposedFact } from '../schemas/evidence.js';

export type CoverageCheckResult =
  | { ok: true; attemptedFieldIds: string[]; remainingFieldIds: string[] }
  | { ok: false; violations: string[] };

/**
 * Validate that a coverage is in a final state and consistent with the
 * original request's field list.
 *
 * Returns ok:true with the attemptedFieldIds / remainingFieldIds split that
 * the output contract expects. Returns ok:false with one message per
 * violation; all violations are collected before returning.
 */
export function checkFieldCoverage(
  coverage: FieldCoverage,
  requestedFieldIds: readonly string[],
): CoverageCheckResult {
  const requested = new Set(requestedFieldIds);
  const violations: string[] = [];

  for (const record of coverage.records) {
    if (record.state !== 'completed' && record.state !== 'remaining') {
      violations.push(`${record.fieldId} is ${record.state} (expected completed or remaining)`);
    }
    if (!requested.has(record.fieldId)) {
      violations.push(`${record.fieldId} is not in requestedFieldIds`);
    }
  }

  if (violations.length > 0) {
    return { ok: false, violations };
  }

  return { ok: true, ...coverageFieldLists(coverage) };
}

/**
 * Move every pending, assigned, or attempted field to remaining, then save.
 * Fields already completed or remaining are untouched.
 */
export function finalizeFieldCoverage(workspacePath: string): void {
  const coverage = readFieldCoverage(workspacePath);
  const updated = markUnfinishedRemaining(coverage);
  saveFieldCoverage(workspacePath, updated);
}

// ---------------------------------------------------------------------------
// Density reading
// ---------------------------------------------------------------------------

/** Recognized unit strings for a density expressed as units per acre. */
const UNITS_PER_ACRE = new Set([
  'units/acre',
  'du/acre',
  'du/ac',
  'unit/acre',
  'DU/AC',
  'units per acre',
  'dwelling units per acre',
]);

export type DensityResult =
  | {
      kind: 'ok';
      densityUnitsPerAcre: number;
      densitySourceId: string;
      densityEvidenceId: string;
    }
  | {
      kind: 'indeterminate';
      reason: 'no-evidence' | 'missing-value' | 'conflicting-density' | 'conflicting-values';
    };

/**
 * Read the numeric standards.max_density from the evidence store.
 *
 * Only items that carry a normalizedValue with a recognized units-per-acre
 * unit qualify.  Quotation items (direct-source-quotation) that contain the
 * raw ordinance text but no normalizedValue are silently ignored — they are
 * source citations, not numeric evidence, and their evidence-id sort position
 * must not affect the result.
 *
 * Returns:
 *   no-evidence        — no standards.max_density items at all
 *   missing-value      — items exist but none carry a qualifying normalizedValue
 *   conflicting-density — a ConflictRecord involves a qualifying item
 *   conflicting-values  — multiple qualifying items disagree on the numeric
 */
export function readDensityFromEvidence(workspacePath: string, taskId: string): DensityResult {
  const store = readEvidenceStore(workspacePath, taskId);
  const densityItems = store.evidence.filter((item) => item.subjectId === 'standards.max_density');

  if (densityItems.length === 0) {
    return { kind: 'indeterminate', reason: 'no-evidence' };
  }

  const qualifyingItems = densityItems.filter(
    (item) =>
      item.fact.normalizedValue !== undefined && UNITS_PER_ACRE.has(item.fact.normalizedValue.unit),
  );

  if (qualifyingItems.length === 0) {
    return { kind: 'indeterminate', reason: 'missing-value' };
  }

  const qualifyingIds = new Set(qualifyingItems.map((item) => item.evidenceId));
  const hasConflict = store.conflicts.some(
    (c) =>
      c.subjectId === 'standards.max_density' && c.evidenceIds.some((id) => qualifyingIds.has(id)),
  );
  if (hasConflict) {
    return { kind: 'indeterminate', reason: 'conflicting-density' };
  }

  const distinctNumerics = new Set(
    qualifyingItems.map((item) => item.fact.normalizedValue!.numeric),
  );
  if (distinctNumerics.size > 1) {
    return { kind: 'indeterminate', reason: 'conflicting-values' };
  }

  const item = qualifyingItems[0]!;
  return {
    kind: 'ok',
    densityUnitsPerAcre: item.fact.normalizedValue!.numeric,
    densitySourceId: item.fact.sourceId,
    densityEvidenceId: item.evidenceId,
  };
}

// ---------------------------------------------------------------------------
// Assemblage max-units derivation
// ---------------------------------------------------------------------------

export interface DeriveMaxUnitsOptions {
  /** ISO-8601 date: when the derivation was run. */
  producedAt: string;
  /** ISO-8601 date: when the evidence record is considered recorded. */
  recordedAt: string;
}

export type DeriveMaxUnitsResult =
  | {
      kind: 'derived';
      maxUnits: number;
      totalAcres: number;
      densityUnitsPerAcre: number;
      /** EvidenceItem id written to the store. */
      evidenceId: string;
      /**
       * Pass as Finding.Derived.inputFactIds when building the DossierPatch.
       * inputFactIds / assumptions are not persisted in the evidence store
       * (checklist item 6 PARTIAL).
       */
      inputFieldIds: string[];
    }
  | { kind: 'indeterminate'; reason: string };

/**
 * Derive standards.max_units for a site workspace and ingest the result.
 *
 * Returns indeterminate — without writing any evidence — when parcel acreage
 * or density evidence is missing, conflicting, or carries an incompatible
 * unit (Amendment 5).
 *
 * On success, ingests one calculated-quantity EvidenceItem whose sourceId
 * is the density standard's source, NOT the assessor record (Amendment 1,
 * condition 2). Call prepareEvidenceOutput separately to build the patch.
 */
export function deriveAssemblageMaxUnits(
  workspacePath: string,
  taskId: string,
  options: DeriveMaxUnitsOptions,
): DeriveMaxUnitsResult {
  // Amendment 5: return before any writes if either input is indeterminate.
  const acresResult = readAssemblageAcres(workspacePath, taskId);
  if (acresResult.kind === 'indeterminate') {
    return { kind: 'indeterminate', reason: `parcel acreage: ${acresResult.reason}` };
  }

  const densityResult = readDensityFromEvidence(workspacePath, taskId);
  if (densityResult.kind === 'indeterminate') {
    return { kind: 'indeterminate', reason: `density: ${densityResult.reason}` };
  }

  const { totalAcres } = acresResult;
  const { densityUnitsPerAcre, densitySourceId } = densityResult;

  // density in units/acre → denominator=1; integer-order arithmetic.
  const maxUnits = calcMaxUnitsRatio(totalAcres, densityUnitsPerAcre, 1);

  const factId = evidenceRecordId('fact', taskId, {
    fieldId: 'standards.max_units',
    totalAcres,
    densityUnitsPerAcre,
    maxUnits,
  });
  const evidenceId = evidenceRecordId('evidence', taskId, { factId });

  const derivedFact: ProposedFact = {
    factId,
    value: String(maxUnits),
    normalizedValue: { numeric: maxUnits, unit: 'units' },
    supportingPassage: `${maxUnits} units = floor(${totalAcres} acres × ${densityUnitsPerAcre} du/acre)`,
    claimType: 'calculated-quantity',
    derivation: 'arithmetic-from-cited-inputs',
    sourceId: densitySourceId,
    assumptions: [
      'density unit is compatible with units/acre',
      'floor rounding applied',
      'acreage is gross area, not net or buildable area',
    ],
    calculationVersion: ACREAGE_CALC_VERSION,
  };

  const derivedEvidence: EvidenceItem = {
    evidenceId,
    subjectId: 'standards.max_units',
    fact: derivedFact,
    confidence: 'high',
    confidenceRationale:
      'Deterministic floor arithmetic from adopted parcel acreage and density standard.',
    recordedAt: options.recordedAt,
  };

  ingestResearchBatch(workspacePath, taskId, {
    kind: 'stage-proposals',
    proposals: { taskId, evidence: [derivedEvidence] },
  });

  return {
    kind: 'derived',
    maxUnits,
    totalAcres,
    densityUnitsPerAcre,
    evidenceId,
    inputFieldIds: ['parcel.gross_acres', 'standards.max_density'],
  };
}
