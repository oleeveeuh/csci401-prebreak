/**
 * PB-033: development-standards synthesis stage.
 *
 * For each standards.* field in the task's requestedFieldIds, builds a
 * land-use assignment from PB-029's code-and-statute outcome, launches the
 * land-use specialist, validates the result, rejects any conclusion reading
 * that rests on waiver-only evidence, and adopts the packet into PB-021.
 * Fields outside standards.* are ignored. Fields whose evidence has not yet
 * been adopted into the store are refused before any model call.
 *
 * One model call per field: 20 fields = 20 calls.
 *
 * Lead routing note (for Rishi, PB-016, and Ian, PB-043):
 * DOMAIN_ROLES['standards'] in lead-plan.ts currently maps to 'zoning-scout';
 * this stage uses 'land-use-researcher'. Until that table is updated, invoke
 * this stage directly from the run driver — do not route through Lead dispatch.
 */
import { z } from 'zod';
import { IsoDate, Jurisdiction } from '../schemas/project-input.js';
import { getField } from '../schemas/field-catalog.js';
import {
  LaunchInterrupted,
  RunBudgetRefusal,
  launchSentNothing,
  type SubagentLimits,
  type SubagentRequest,
  type SubagentResult,
  type UsageSnapshot,
} from '../harness/types.js';
import {
  buildLandUseRequest,
  landUsePacketId,
  validateLandUseResult,
  type LandUseResult,
} from './land-use.js';
import {
  composeLandUseAssignment,
  type ExcludedCandidate,
  type LandUseAssignmentOptions,
} from './land-use-assembly.js';
import { adoptLandUseResult, type LandUseAdoption } from './land-use-adopt.js';
import { landUseEvidenceFromLaw, type LawHandoff } from './land-use-from-law.js';
import { readEvidenceStore, evidenceRecordId } from '../evidence/store.js';
import type { DerivationRederiver } from '../evidence/verify-claims.js';
import { ingestResearchBatch } from './packet-ingestion.js';
import {
  NORMALIZED_STANDARDS_FIELDS,
  normalizeDevelopmentStandard,
} from '../calculations/standards-normalize.js';

// ---------------------------------------------------------------------------
// PB-033: deterministic density ingestion
// ---------------------------------------------------------------------------

/**
 * Phrase that must appear in a standards.max_density quotation before we can
 * derive a numeric density arithmetically. The AE-zone row of Table 2-3 uses
 * "zone designation" to describe the denominator (e.g. "1 DU/zone designation
 * number"). Any quotation that does not contain this phrase came from a
 * different section and must not be used for arithmetic derivation.
 */
const DENSITY_ZONE_PHRASE = /zone\s+designation/i;

/** Version label for the AE-zone density arithmetic formula. */
export const DENSITY_CALC_VERSION = 'pb033-v1';

export type DeterministicDensityResult =
  | { kind: 'derived'; evidenceId: string }
  | { kind: 'idempotent'; evidenceId: string }
  | { kind: 'skipped'; reason: string };

/**
 * The density rule itself: the phrase guard, then 1 du per zone-designation-
 * number acres through normalizeDevelopmentStandard. Shared by the writer
 * (ingestDeterministicDensity) and the verifier's re-deriver, so verification
 * re-runs exactly the arithmetic that produced the stored value.
 */
export function densityFromQuotation(
  quotedText: string,
  zoneDesignation: string,
): { kind: 'derived'; numeric: number; unit: string } | { kind: 'skipped'; reason: string } {
  if (!DENSITY_ZONE_PHRASE.test(quotedText)) {
    return {
      kind: 'skipped',
      reason:
        'quotation text does not contain "zone designation"; ' +
        'cannot derive density arithmetically from this passage',
    };
  }
  const normResult = normalizeDevelopmentStandard(
    'standards.max_density',
    quotedText,
    zoneDesignation,
  );
  if (normResult.kind === 'indeterminate') {
    return { kind: 'skipped', reason: `normalization failed: ${normResult.reason}` };
  }
  return { kind: 'derived', ...normResult.normalizedValue };
}

/** The re-deriver's name; its version is DENSITY_CALC_VERSION. */
export const DENSITY_REDERIVER_NAME = 'pb033-density-rederiver';

/** The passage a computed standard writes ends by naming its quotation. */
const NAMED_QUOTATION = /Source quotation evidence: (\S+)\.$/;
/** A passage the Workspace Lead writes also names the zone code evidence it read. */
const NAMED_ZONE = /Zone code evidence: ([^\s.]+)\./;

/**
 * The comparison key of a zone code: "AE-20", "AE20", and "ae 20" are one
 * code. The rule reads the designation number the same way from each.
 */
export function zoneCodeKey(code: string): string {
  return code
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '');
}

/** The passage of a computed max_density fact, naming the inputs it read. */
export function densityDerivedPassage(
  numeric: number,
  unit: string,
  zoneDesignation: string,
  quotationEvidenceId: string,
  zoneEvidenceId?: string,
): string {
  return (
    `Density ${numeric} ${unit} derived arithmetically: 1 / ${zoneDesignation} zone designation number. ` +
    (zoneEvidenceId !== undefined ? `Zone code evidence: ${zoneEvidenceId}. ` : '') +
    `Source quotation evidence: ${quotationEvidenceId}.`
  );
}

type StoredEvidence = Parameters<DerivationRederiver['recompute']>[0]['evidence'];
type Unconfirmed = { outcome: 'inputs-unconfirmed'; reason: string };
const unconfirmed = (reason: string): Unconfirmed => ({ outcome: 'inputs-unconfirmed', reason });

/** A stored reading of the source (not a value computed from one). */
const isReading = (derivation: string): boolean =>
  derivation === 'direct-source-quotation' || derivation === 'source-extracted-value';

/**
 * The quotation a computed standard reads: the stored item its passage names.
 * Without a named item, the one stored quotation for the field (the PB-033
 * writer's rule). The computed fact must cite the quotation's source and page.
 */
export function namedStandardQuotation(
  fieldId: string,
  fact: { supportingPassage: string; sourceId: string; supportingLocator?: string | undefined },
  evidence: StoredEvidence,
): { item: StoredEvidence[number] } | Unconfirmed {
  const named = NAMED_QUOTATION.exec(fact.supportingPassage)?.[1];
  const quotation = evidence.find(
    (item) =>
      item.evidenceId === named && item.subjectId === fieldId && isReading(item.fact.derivation),
  );
  if (quotation === undefined) {
    const quotations = evidence.filter(
      (item) => item.subjectId === fieldId && item.fact.derivation === 'direct-source-quotation',
    );
    if (quotations.length !== 1) {
      return unconfirmed(
        `${quotations.length} ${fieldId} quotations are stored; the rule reads exactly one`,
      );
    }
    return unconfirmed('the computed value does not name the stored quotation it reads');
  }
  if (
    quotation.fact.sourceId !== fact.sourceId ||
    quotation.fact.supportingLocator !== fact.supportingLocator
  ) {
    return unconfirmed('the computed value does not cite the source and page of its quotation');
  }
  return { item: quotation };
}

/**
 * The zone code a computed standard reads. A Lead-written passage names the
 * land_use.base_zoning_code evidence it read, and only that item counts (a
 * retried field's earlier attempt cannot make it ambiguous). Otherwise every
 * stored zone code must be one code, compared by `zoneCodeKey`.
 */
export function namedZoneCode(
  passage: string,
  evidence: StoredEvidence,
  required = false,
): { zone: string; evidenceIds: string[] } | Unconfirmed {
  const named = NAMED_ZONE.exec(passage)?.[1];
  if (named !== undefined) {
    const item = evidence.find(
      (entry) => entry.evidenceId === named && entry.subjectId === 'land_use.base_zoning_code',
    );
    if (item === undefined) {
      return unconfirmed(`the land_use.base_zoning_code evidence ${named} it names is not stored`);
    }
    return { zone: item.fact.value.trim(), evidenceIds: [item.evidenceId] };
  }
  if (required) return unconfirmed('the computed value does not name the zone code it reads');
  const zoning = evidence.filter((item) => item.subjectId === 'land_use.base_zoning_code');
  const keys = new Set(zoning.map((item) => zoneCodeKey(item.fact.value)));
  const codes = [...new Set(zoning.map((item) => item.fact.value.trim()))].sort();
  if (keys.size !== 1) {
    return unconfirmed(
      keys.size === 0
        ? 'no land_use.base_zoning_code is stored, so the zone designation the rule reads cannot be confirmed'
        : `${keys.size} different land_use.base_zoning_code values are stored (${codes.join(', ')}); the rule reads one`,
    );
  }
  return { zone: codes[0]!, evidenceIds: zoning.map((item) => item.evidenceId) };
}

/**
 * PB-057: the verifier's re-deriver for the computed standards.max_density.
 * It confirms both inputs the rule relies on from stored evidence — the
 * density quotation the computed fact names and cites, and the zone code
 * (the item a Lead-written passage names, else the one stored
 * land_use.base_zoning_code value) — then re-runs the rule. Inputs it cannot
 * confirm leave the value unverifiable; it never falls back to a case's
 * configured zoning district.
 */
export function deterministicDensityRederiver(): DerivationRederiver {
  return {
    name: DENSITY_REDERIVER_NAME,
    version: DENSITY_CALC_VERSION,
    recompute({ fieldId, fact, evidence }) {
      if (
        fieldId !== 'standards.max_density' ||
        fact.derivation !== 'arithmetic-from-cited-inputs' ||
        fact.calculationVersion !== DENSITY_CALC_VERSION
      ) {
        return { outcome: 'not-mine' };
      }
      const quotation = namedStandardQuotation('standards.max_density', fact, evidence);
      if ('outcome' in quotation) return quotation;
      const zoning = namedZoneCode(fact.supportingPassage, evidence);
      if ('outcome' in zoning) return zoning;
      const density = densityFromQuotation(quotation.item.fact.value, zoning.zone);
      if (density.kind === 'skipped') {
        return unconfirmed(`the rule does not apply to the stored inputs: ${density.reason}`);
      }
      return {
        outcome: 'recomputed',
        value: `${density.numeric} ${density.unit}`,
        rule: `the PB-033 density rule ${DENSITY_CALC_VERSION} (1 du per zone-designation-number acres, zone ${zoning.zone})`,
        inputEvidenceIds: [quotation.item.evidenceId, ...zoning.evidenceIds].sort(),
      };
    },
  };
}

/** Version label for the Lead's AE-zone minimum lot area rule. */
export const LOT_AREA_CALC_VERSION = 'lead-lot-area-v1';

/**
 * The AE-zone minimum lot area rule: when the quoted Table 2-3 row defers
 * to the zone designation (the "zone designation" phrase guard the density
 * rule uses), the minimum lot area is the designation number in acres
 * (AE-20 → 20 acres), through normalizeDevelopmentStandard. A row that
 * states its own number is not this rule's: it is read as stated.
 */
export function minLotAreaFromQuotation(
  quotedText: string,
  zoneDesignation: string,
): { kind: 'derived'; numeric: number; unit: string } | { kind: 'skipped'; reason: string } {
  if (!DENSITY_ZONE_PHRASE.test(quotedText)) {
    return {
      kind: 'skipped',
      reason:
        'quotation text does not contain "zone designation"; ' +
        'the minimum lot area is not derived from the zone designation for this passage',
    };
  }
  const normalized = normalizeDevelopmentStandard(
    'standards.min_lot_area',
    quotedText,
    zoneDesignation,
  );
  if (normalized.kind === 'indeterminate') {
    return { kind: 'skipped', reason: `normalization failed: ${normalized.reason}` };
  }
  return { kind: 'derived', ...normalized.normalizedValue };
}

/** True when a quoted standard defers to the zone designation (Table 2-3's AE rows). */
export function defersToZoneDesignation(quotedText: string): boolean {
  return DENSITY_ZONE_PHRASE.test(quotedText);
}

/** The passage of a computed min_lot_area fact, naming the inputs it read. */
export function minLotAreaDerivedPassage(
  numeric: number,
  unit: string,
  zoneDesignation: string,
  quotationEvidenceId: string,
  zoneEvidenceId: string,
): string {
  return (
    `Minimum lot area ${numeric} ${unit} derived from the zone designation number of ${zoneDesignation}. ` +
    `Zone code evidence: ${zoneEvidenceId}. Source quotation evidence: ${quotationEvidenceId}.`
  );
}

/** The re-deriver's name for the minimum lot area rule. */
export const LOT_AREA_REDERIVER_NAME = 'lead-lot-area-rederiver';

/**
 * The verifier's re-deriver for a computed standards.min_lot_area: it
 * confirms the quotation and the zone code the computed fact names (both are
 * required; there is no store-wide fallback for this rule), then re-runs
 * minLotAreaFromQuotation.
 */
export function minLotAreaRederiver(): DerivationRederiver {
  return {
    name: LOT_AREA_REDERIVER_NAME,
    version: LOT_AREA_CALC_VERSION,
    recompute({ fieldId, fact, evidence }) {
      if (
        fieldId !== 'standards.min_lot_area' ||
        fact.derivation !== 'arithmetic-from-cited-inputs' ||
        fact.calculationVersion !== LOT_AREA_CALC_VERSION
      ) {
        return { outcome: 'not-mine' };
      }
      const quotation = namedStandardQuotation('standards.min_lot_area', fact, evidence);
      if ('outcome' in quotation) return quotation;
      const zoning = namedZoneCode(fact.supportingPassage, evidence, true);
      if ('outcome' in zoning) return zoning;
      const area = minLotAreaFromQuotation(quotation.item.fact.value, zoning.zone);
      if (area.kind === 'skipped') {
        return unconfirmed(`the rule does not apply to the stored inputs: ${area.reason}`);
      }
      return {
        outcome: 'recomputed',
        value: `${area.numeric} ${area.unit}`,
        rule: `the AE minimum lot area rule ${LOT_AREA_CALC_VERSION} (the zone designation number in acres, zone ${zoning.zone})`,
        inputEvidenceIds: [quotation.item.evidenceId, ...zoning.evidenceIds].sort(),
      };
    },
  };
}

/**
 * Derive a numeric standards.max_density evidence item from the PB-029
 * direct-source-quotation already in the store.
 *
 * Guards:
 *  - Exactly one quotation item must exist (zero or several → skipped).
 *  - The quotation text must contain "zone designation" (phrase guard).
 *  - normalizeDevelopmentStandard must return ok for the given zoneDesignation.
 *
 * The derived item uses derivation 'arithmetic-from-cited-inputs' (not
 * 'source-extracted-value', which would claim the numeric is verbatim in the
 * source, and not 'computed-by-tool', which is for black-box tools). The same
 * sourceId and page locator as the PB-029 quotation are preserved. Idempotent:
 * re-running with the same inputs adds nothing and returns {kind:'idempotent'}.
 */
export function ingestDeterministicDensity(
  workspacePath: string,
  taskId: string,
  zoneDesignation: string | undefined,
): DeterministicDensityResult {
  if (zoneDesignation === undefined || zoneDesignation.trim() === '') {
    return { kind: 'skipped', reason: 'no zone designation provided' };
  }

  const store = readEvidenceStore(workspacePath, taskId);
  const quotationItems = store.evidence.filter(
    (item) =>
      item.subjectId === 'standards.max_density' &&
      item.fact.derivation === 'direct-source-quotation',
  );

  if (quotationItems.length === 0) {
    return { kind: 'skipped', reason: 'no standards.max_density quotation in store' };
  }
  if (quotationItems.length > 1) {
    return {
      kind: 'skipped',
      reason: `${quotationItems.length} standards.max_density quotation items in store; expected exactly 1`,
    };
  }

  const quotation = quotationItems[0]!;
  const density = densityFromQuotation(quotation.fact.value, zoneDesignation);
  if (density.kind === 'skipped') return density;
  const { numeric, unit } = density;

  const factId = evidenceRecordId('fact', taskId, {
    fieldId: 'standards.max_density',
    derivedFrom: quotation.evidenceId,
    numeric,
    unit,
  });
  const evidenceId = evidenceRecordId('evidence', taskId, { factId });

  // Idempotent: re-running with the same inputs must add nothing.
  if (store.evidence.some((item) => item.evidenceId === evidenceId)) {
    return { kind: 'idempotent', evidenceId };
  }

  const derivedFact = {
    factId,
    value: `${numeric} ${unit}`,
    normalizedValue: { numeric, unit },
    supportingPassage:
      `Density ${numeric} ${unit} derived arithmetically: 1 / ${zoneDesignation} zone designation number. ` +
      `Source quotation evidence: ${quotation.evidenceId}.`,
    ...(quotation.fact.supportingLocator !== undefined
      ? { supportingLocator: quotation.fact.supportingLocator }
      : {}),
    sourceId: quotation.fact.sourceId,
    claimType: 'regulatory-standard' as const,
    derivation: 'arithmetic-from-cited-inputs' as const,
    assumptions: [
      `AE-zone pattern: 1 du per zone-designation-number acres (zone = ${zoneDesignation})`,
    ],
    calculationVersion: DENSITY_CALC_VERSION,
  };

  const derivedEvidence = {
    evidenceId,
    subjectId: 'standards.max_density' as const,
    fact: derivedFact,
    confidence: 'high' as const,
    confidenceRationale: `Deterministic arithmetic: 1 unit per zone designation number for zone ${zoneDesignation}.`,
    recordedAt: quotation.recordedAt,
  };

  ingestResearchBatch(workspacePath, taskId, {
    kind: 'stage-proposals',
    proposals: { taskId, evidence: [derivedEvidence] },
  });

  return { kind: 'derived', evidenceId };
}

/** Fields code answers before synthesis, and the evidence that shows it did. */
const DETERMINISTIC_EVIDENCE = new Map<
  string,
  { derivation: 'arithmetic-from-cited-inputs' | 'source-extracted-value'; writer: string }
>([
  [
    'standards.max_density',
    { derivation: 'arithmetic-from-cited-inputs', writer: 'ingestDeterministicDensity' },
  ],
  ['standards.allowed_uses', { derivation: 'source-extracted-value', writer: 'ingestUseTable' }],
]);

export const STANDARDS_DOMAIN = 'standards' as const;

export type StandardsRuntime = Pick<
  { launchSubagent(request: SubagentRequest): Promise<SubagentResult> },
  'launchSubagent'
>;

export const StandardsSynthesisOptions = z.strictObject({
  requestedFieldIds: z.array(z.string().min(1)).min(1).max(139),
  dryRun: z.boolean().default(false),
  producedAt: IsoDate,
  recordedAt: IsoDate,
  createdAt: IsoDate.optional(),
  jurisdictions: z.array(Jurisdiction).max(32).default([]),
  lookupLimitations: z.array(z.string().trim().min(1).max(1024)).max(24).default([]),
  requiresLegalCounsel: z.boolean().default(false),
  maxRequestBytes: z.number().int().positive().max(32_768).optional(),
  limits: z.strictObject({
    maxElapsedMs: z.number().int().positive(),
    maxOutputTokens: z.number().int().positive().optional(),
  }),
});
export type StandardsSynthesisOptions = z.input<typeof StandardsSynthesisOptions>;

export interface StandardsSynthesisInputs {
  handoffs: { law: LawHandoff };
  /** Required unless dryRun. */
  runtime?: StandardsRuntime;
  /** Packet ID per field; default is the deterministic landUsePacketId. */
  packetIdFor?: (fieldId: string) => string;
  /** Question per field; default names the catalog label. */
  questionFor?: (fieldId: string) => string;
  /**
   * Zone designation code for the site (e.g. 'AE-20', 'AE20').
   * Required for normalization of standards.max_density and standards.min_lot_area;
   * omitting it causes those fields to remain after normalization.
   */
  zoneDesignation?: string;
}

export type StandardsFieldOutcome =
  | { fieldId: string; kind: 'waiver-only'; reason: string }
  | { fieldId: string; kind: 'precondition-failed'; missingIds: string[]; reason: string }
  | { fieldId: string; kind: 'refused'; reason: string; excluded: ExcludedCandidate[] }
  | {
      fieldId: string;
      kind: 'planned';
      assignmentSha256: string;
      evidenceCount: number;
      requestBytes: number;
    }
  | {
      fieldId: string;
      kind: 'adopted';
      assignmentSha256: string;
      resolutionStatus: LandUseResult['packet']['resolutionStatus'];
      requiresLegalCounsel: boolean;
      usage: UsageSnapshot;
      adoption: LandUseAdoption;
    }
  | {
      fieldId: string;
      kind: 'waiver-reading-rejected';
      assignmentSha256: string;
      waiverEvidenceIds: string[];
      usage: UsageSnapshot;
    }
  | {
      fieldId: string;
      kind: 'normalization-rejected';
      assignmentSha256: string;
      /** The indeterminate reason from normalizeDevelopmentStandard. */
      reason: string;
      /** Absent when the field was blocked pre-launch (Scope 2); present when blocked post-launch. */
      usage?: UsageSnapshot;
    }
  | {
      fieldId: string;
      /** Scope 3: max_density or allowed_uses skipped because deterministic evidence is already in store. */
      kind: 'deterministic-skipped';
      reason: string;
      /** The existing evidence ID from ingestDeterministicDensity. */
      existingEvidenceId: string;
    }
  | {
      fieldId: string;
      kind: 'failed';
      assignmentSha256?: string;
      stage: 'launch' | 'validate' | 'adopt';
      reason: string;
      usage?: UsageSnapshot;
      /** The launch was refused before anything was sent: not a request. */
      notSent?: true;
    };

export interface StandardsSynthesis {
  taskId: string;
  outcomes: StandardsFieldOutcome[];
  /**
   * True when the run was interrupted at a launch: the loop stopped there,
   * and that field and the ones after it are remaining with no outcome.
   */
  interrupted: boolean;
  /** Standards.* fields that reached an adopted outcome. */
  attemptedFieldIds: string[];
  /** Standards.* fields that did not reach an adopted outcome. */
  remainingFieldIds: string[];
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function usageOf(error: unknown): UsageSnapshot | undefined {
  // A run-budget refusal partway through a launch carries what the launch
  // already spent as usageSoFar (code review fix).
  if (error instanceof RunBudgetRefusal) return error.usageSoFar;
  const u = (error as { usage?: unknown } | null)?.usage;
  return typeof u === 'object' && u !== null ? (u as UsageSnapshot) : undefined;
}

/** Run the land-use specialist for each standards.* field and adopt what validates. */
export async function runStandardsSynthesis(
  workspacePath: string,
  taskId: string,
  inputs: StandardsSynthesisInputs,
  optionsInput: unknown,
): Promise<StandardsSynthesis> {
  const options = StandardsSynthesisOptions.parse(optionsInput);
  if (!options.dryRun && inputs.runtime === undefined) {
    throw new Error('runStandardsSynthesis: a runtime is required unless dryRun is set');
  }

  // Gate: only standards.* fields in requestedFieldIds
  const seen = new Set<string>();
  const standardsFields = options.requestedFieldIds.filter((id) => {
    if (seen.has(id)) return false;
    seen.add(id);
    const field = getField(id);
    return field !== undefined && field.domain === STANDARDS_DOMAIN;
  });

  const outcomes: StandardsFieldOutcome[] = [];
  const attemptedFieldIds: string[] = [];
  const remainingFieldIds: string[] = [];

  let interrupted = false;
  for (const [fieldIndex, fieldId] of standardsFields.entries()) {
    const field = getField(fieldId)!;
    const parts = landUseEvidenceFromLaw(inputs.handoffs.law, fieldId);

    // Identify waiver evidence IDs (guidance treatment = variance/waiver)
    const waiverEvidenceIds = new Set(
      parts.evidence
        .filter((item) => item.assessment.treatment === 'guidance')
        .map((item) => item.assessment.evidenceId),
    );

    // Waiver-only gate: require at least one binding-requirement before assembly
    const hasBaseRequirement = parts.evidence.some(
      (item) => item.assessment.treatment === 'binding-requirement',
    );
    if (!hasBaseRequirement && parts.evidence.length > 0) {
      outcomes.push({
        fieldId,
        kind: 'waiver-only',
        reason:
          `${fieldId} has only guidance evidence (waiver or variance); ` +
          'a base regulatory requirement must exist before assembly',
      });
      remainingFieldIds.push(fieldId);
      continue;
    }

    // Precondition: stage proposals must already be in the evidence store
    if (!options.dryRun) {
      const store = readEvidenceStore(workspacePath, taskId);
      const storedIds = new Set(store.evidence.map((item) => item.evidenceId));
      const missingIds = parts.evidence
        .map((item) => item.assessment.evidenceId)
        .filter((id) => !storedIds.has(id));
      if (missingIds.length > 0) {
        outcomes.push({
          fieldId,
          kind: 'precondition-failed',
          missingIds,
          reason:
            `PB-029 evidence IDs not yet adopted into the store: ${missingIds.join(', ')}. ` +
            'Call appendEvidence with the PB-029 proposals before running the standards stage.',
        });
        remainingFieldIds.push(fieldId);
        continue;
      }

      // Scope 3: skip paid launch when code already wrote the field's evidence:
      // standards.max_density from ingestDeterministicDensity, and (PB-059)
      // standards.allowed_uses from ingestUseTable.  The store was just read; reuse it.
      const deterministic = DETERMINISTIC_EVIDENCE.get(fieldId);
      if (deterministic !== undefined) {
        const derivedItem = store.evidence.find(
          (item) => item.subjectId === fieldId && item.fact.derivation === deterministic.derivation,
        );
        if (derivedItem !== undefined) {
          outcomes.push({
            fieldId,
            kind: 'deterministic-skipped',
            reason:
              `deterministic evidence ${derivedItem.evidenceId} is already in the store ` +
              `from ${deterministic.writer}; paid launch skipped`,
            existingEvidenceId: derivedItem.evidenceId,
          });
          attemptedFieldIds.push(fieldId);
          continue;
        }
      }
    }

    const assemblyOptions: LandUseAssignmentOptions = {
      fieldId,
      packetId: inputs.packetIdFor?.(fieldId) ?? landUsePacketId(taskId, fieldId),
      producedAt: options.producedAt,
      task: {
        taskId,
        question:
          inputs.questionFor?.(fieldId) ??
          `What does the governing law provide for ${field.label} (${fieldId})?`,
        jurisdictions: options.jurisdictions,
        createdAt: options.createdAt ?? options.producedAt,
      },
      lookupLimitations: options.lookupLimitations,
      requiresLegalCounsel: options.requiresLegalCounsel,
      maxRequestBytes: options.maxRequestBytes ?? 32_768,
    };

    const built = composeLandUseAssignment([parts], assemblyOptions);
    if (built.kind === 'refused') {
      outcomes.push({ fieldId, kind: 'refused', reason: built.reason, excluded: built.excluded });
      remainingFieldIds.push(fieldId);
      continue;
    }

    const { assignment } = built;
    const limits: SubagentLimits = {
      maxElapsedMs: options.limits.maxElapsedMs,
      ...(options.limits.maxOutputTokens !== undefined
        ? { maxOutputTokens: options.limits.maxOutputTokens }
        : {}),
    };
    const request = buildLandUseRequest(assignment, limits);
    const assignmentSha256 = (JSON.parse(request.task) as { assignmentSha256: string })
      .assignmentSha256;

    if (options.dryRun) {
      outcomes.push({
        fieldId,
        kind: 'planned',
        assignmentSha256,
        evidenceCount: assignment.evidence.length,
        requestBytes: built.requestBytes,
      });
      continue;
    }

    // Scope 2: always-blocked fields must not reach the launcher.
    // standards.max_lot_coverage is permanently blocked: Table 2-3 says "None (10)" but
    // footnote (10) is not in the saved Article 2 source, so normalization is always indeterminate.
    if (fieldId === 'standards.max_lot_coverage') {
      const preNorm = normalizeDevelopmentStandard(fieldId, '', inputs.zoneDesignation);
      if (preNorm.kind === 'indeterminate') {
        outcomes.push({
          fieldId,
          kind: 'normalization-rejected',
          assignmentSha256,
          reason: preNorm.reason,
          // usage absent: the launch was skipped pre-launch.
        });
        remainingFieldIds.push(fieldId);
        continue;
      }
    }

    let run: SubagentResult;
    try {
      run = await inputs.runtime!.launchSubagent(request);
    } catch (error) {
      // Interrupted before sending: stop here, leaving this field and the
      // rest remaining (code review fix).
      if (error instanceof LaunchInterrupted) {
        interrupted = true;
        remainingFieldIds.push(...standardsFields.slice(fieldIndex));
        break;
      }
      const reported = usageOf(error);
      outcomes.push({
        fieldId,
        kind: 'failed',
        assignmentSha256,
        stage: 'launch',
        reason: describe(error),
        ...(reported !== undefined ? { usage: reported } : {}),
        ...(launchSentNothing(error) ? { notSent: true as const } : {}),
      });
      remainingFieldIds.push(fieldId);
      continue;
    }

    // Accept structured parse from adapter; fall back to raw finalText (ScriptedRuntime)
    let candidate: unknown = run.structured;
    if (candidate === undefined && run.structuredParseError === undefined) {
      try {
        candidate = JSON.parse(run.finalText);
      } catch {
        outcomes.push({
          fieldId,
          kind: 'failed',
          assignmentSha256,
          stage: 'validate',
          reason: 'reply is not JSON',
          usage: run.usage,
        });
        remainingFieldIds.push(fieldId);
        continue;
      }
    }
    if (run.structuredParseError !== undefined) {
      outcomes.push({
        fieldId,
        kind: 'failed',
        assignmentSha256,
        stage: 'validate',
        reason: run.structuredParseError,
        usage: run.usage,
      });
      remainingFieldIds.push(fieldId);
      continue;
    }

    let result: LandUseResult;
    try {
      result = validateLandUseResult(assignment, candidate);
    } catch (error) {
      outcomes.push({
        fieldId,
        kind: 'failed',
        assignmentSha256,
        stage: 'validate',
        reason: describe(error),
        usage: run.usage,
      });
      remainingFieldIds.push(fieldId);
      continue;
    }

    // Reject if reading cites only waiver evidence IDs
    const reading = result.conclusion?.reading;
    if (
      reading !== undefined &&
      reading.basisEvidenceIds.length > 0 &&
      reading.basisEvidenceIds.every((id) => waiverEvidenceIds.has(id))
    ) {
      outcomes.push({
        fieldId,
        kind: 'waiver-reading-rejected',
        assignmentSha256,
        waiverEvidenceIds: [...waiverEvidenceIds],
        usage: run.usage,
      });
      remainingFieldIds.push(fieldId);
      continue;
    }

    // Normalization gate (PB-033): block adoption for fields whose deterministic
    // value cannot be established from the saved source.  Must run BEFORE adoption
    // because the evidence store is append-only; a post-adoption correction is not
    // possible.
    //
    // standards.max_lot_coverage is always blocked: Table 2-3 says "None (10)" but
    // footnote (10) is not in the saved Article 2 source.
    //
    // For all other numeric standards fields: only run when the model returned an
    // evidenced value.  Unavailable or conflicting results proceed to adoption so
    // that the finding status is recorded in the store.  Fields the normalizer
    // does not cover (standards.allowed_uses) skip the gate; validation against
    // the assignment still applies.
    {
      const alwaysBlock = fieldId === 'standards.max_lot_coverage';
      const hasEvidencedValue =
        result.packet.resolutionStatus === 'evidenced' && result.packet.value !== undefined;
      const normalized = NORMALIZED_STANDARDS_FIELDS.has(fieldId);
      if (alwaysBlock || (hasEvidencedValue && normalized)) {
        const normResult = normalizeDevelopmentStandard(
          fieldId,
          result.packet.value ?? '',
          inputs.zoneDesignation,
        );
        if (normResult.kind === 'indeterminate') {
          outcomes.push({
            fieldId,
            kind: 'normalization-rejected',
            assignmentSha256,
            reason: normResult.reason,
            usage: run.usage,
          });
          remainingFieldIds.push(fieldId);
          continue;
        }
      }
    }

    try {
      const adoption = adoptLandUseResult(workspacePath, taskId, assignment, result, {
        recordedAt: options.recordedAt,
      });
      outcomes.push({
        fieldId,
        kind: 'adopted',
        assignmentSha256,
        resolutionStatus: result.packet.resolutionStatus,
        requiresLegalCounsel: result.requiresLegalCounsel,
        usage: run.usage,
        adoption,
      });
      attemptedFieldIds.push(fieldId);
    } catch (error) {
      outcomes.push({
        fieldId,
        kind: 'failed',
        assignmentSha256,
        stage: 'adopt',
        reason: describe(error),
        usage: run.usage,
      });
      remainingFieldIds.push(fieldId);
    }
  }

  return { taskId, outcomes, interrupted, attemptedFieldIds, remainingFieldIds };
}
