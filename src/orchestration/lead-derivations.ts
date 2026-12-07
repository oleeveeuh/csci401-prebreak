/**
 * Values the Workspace Lead computes in code from cited inputs, so that a
 * calculated value can be verified by re-running its rule rather than by
 * looking for its number in a passage that never states it.
 *
 * Three fields are computed this way when their adopted packet cites the
 * input the rule reads:
 *
 * - `standards.max_density` — the quoted Table 2-3 row defers to the zone
 *   designation ("1 DU/based upon zone designation, as in 1/20 or 1/640"),
 *   and the adopted `land_use.base_zoning_code` supplies it: AE20 gives
 *   1/20 = 0.05 du/acre (the PB-033 rule, DENSITY_CALC_VERSION).
 * - `standards.min_lot_area` — likewise, the designation number in acres:
 *   AE20 gives 20 (LOT_AREA_CALC_VERSION).
 * - `parcel.gross_acres` — a cited area stated in square feet (or square
 *   metres, or hectares) converted to acres with the PB-040 unit rule and
 *   rounded to ACRES_DECIMALS places (LEAD_ACREAGE_CALC_VERSION).
 *
 * Each computed value is stored as its own evidence item
 * (`arithmetic-from-cited-inputs`, with the calculation version), citing the
 * source and locator of the input it read and naming that input's evidence
 * ID (and, for the two standards, the zone code's evidence ID) in its
 * passage. `leadRederiver()` is the verifier's re-deriver for all three: it
 * re-reads the named inputs from stored evidence and re-runs the rule.
 *
 * Pure functions here; the Lead run (lead-run.ts) stores the items and
 * compiles the findings.
 */
import { evidenceRecordId } from '../evidence/store.js';
import type { DerivationRederiver } from '../evidence/verify-claims.js';
import type { EvidenceItem, ProposedFact } from '../schemas/evidence.js';
import type { FindingValue } from '../schemas/finding.js';
import type { ResearchPacket } from '../schemas/research-packet.js';
import {
  SQUARE_FEET_PER_ACRE,
  UNITS_NORM_VERSION,
  areaUnitOf,
  normalizeAreaToAcres,
  parseAreaText,
  parseNumberText,
} from '../calculations/units.js';
import {
  DENSITY_CALC_VERSION,
  LOT_AREA_CALC_VERSION,
  defersToZoneDesignation,
  densityDerivedPassage,
  densityFromQuotation,
  deterministicDensityRederiver,
  minLotAreaDerivedPassage,
  minLotAreaFromQuotation,
  minLotAreaRederiver,
} from './standards-stage.js';

/** Version label for the Lead's acreage conversion (PB-040 units, rounded). */
export const LEAD_ACREAGE_CALC_VERSION = 'lead-acres-v1';
/** Decimal places a computed acreage is rounded to (0.0001 acre is about 4.4 sq ft). */
export const ACRES_DECIMALS = 4;

/** The fields the Lead computes in code when their inputs are cited. */
export const LEAD_DERIVED_FIELDS: ReadonlySet<string> = new Set([
  'standards.max_density',
  'standards.min_lot_area',
  'parcel.gross_acres',
]);

/** A value the Lead computed: the evidence item to store and what it read. */
export interface LeadDerivation {
  fieldId: string;
  /** The computed evidence item (deterministic ID: same inputs, same item). */
  evidence: EvidenceItem;
  /** The typed value the finding publishes. */
  value: FindingValue;
  /** Stored evidence the rule read. */
  inputEvidenceIds: string[];
  /** Other catalog fields whose evidence the rule read. */
  inputFieldIds: string[];
  /** The rule, in words, with its calculation version. */
  method: string;
}

export type LeadDerivationPlan =
  | { kind: 'derived'; derivation: LeadDerivation }
  /** No rule applies: the field is compiled from its evidence as stated. */
  | { kind: 'none' }
  /** A rule applies but cannot produce a value; the field stays remaining. */
  | { kind: 'refused'; reason: string };

/** The adopted zone code a standards rule reads. */
export interface AdoptedZoneCode {
  code: string;
  evidence: EvidenceItem;
}

const isReading = (fact: ProposedFact): boolean =>
  fact.derivation === 'direct-source-quotation' || fact.derivation === 'source-extracted-value';

const byEvidenceId = (a: EvidenceItem, b: EvidenceItem): number =>
  a.evidenceId < b.evidenceId ? -1 : a.evidenceId > b.evidenceId ? 1 : 0;

function computedItem(
  taskId: string,
  fieldId: string,
  input: EvidenceItem,
  fact: Omit<ProposedFact, 'factId' | 'sourceId' | 'supportingLocator' | 'derivation'>,
  identity: unknown,
  rationale: string,
): EvidenceItem {
  const factId = evidenceRecordId('fact', taskId, { fieldId, identity });
  return {
    evidenceId: evidenceRecordId('evidence', taskId, { factId }),
    subjectId: fieldId,
    fact: {
      factId,
      ...fact,
      ...(input.fact.supportingLocator !== undefined
        ? { supportingLocator: input.fact.supportingLocator }
        : {}),
      sourceId: input.fact.sourceId,
      derivation: 'arithmetic-from-cited-inputs',
    },
    confidence: 'high',
    confidenceRationale: rationale,
    recordedAt: input.recordedAt,
  };
}

/**
 * The computed value for a field, when a Lead rule applies to the adopted
 * packet's evidence (`adopted`, the field's stored items from that packet).
 */
export function planLeadDerivation(input: {
  taskId: string;
  fieldId: string;
  packet: ResearchPacket;
  adopted: readonly EvidenceItem[];
  zone: AdoptedZoneCode | undefined;
}): LeadDerivationPlan {
  switch (input.fieldId) {
    case 'standards.max_density':
    case 'standards.min_lot_area':
      return planZoneStandard(input);
    case 'parcel.gross_acres':
      return planAcreage(input);
    default:
      return { kind: 'none' };
  }
}

function planZoneStandard(input: {
  taskId: string;
  fieldId: string;
  adopted: readonly EvidenceItem[];
  zone: AdoptedZoneCode | undefined;
}): LeadDerivationPlan {
  const density = input.fieldId === 'standards.max_density';
  const quotation = input.adopted
    .filter((item) => isReading(item.fact) && defersToZoneDesignation(item.fact.value))
    .sort(byEvidenceId)[0];
  // A row that states its own number is read as stated, and without a zone
  // code the typed reading refuses the field with its own reason.
  if (quotation === undefined || input.zone === undefined) return { kind: 'none' };
  const zone = input.zone;
  const rule = density
    ? densityFromQuotation(quotation.fact.value, zone.code)
    : minLotAreaFromQuotation(quotation.fact.value, zone.code);
  if (rule.kind === 'skipped') {
    return {
      kind: 'refused',
      reason: `the quoted standard defers to the zone designation, but the rule cannot read zone ${zone.code}: ${rule.reason}`,
    };
  }
  const { numeric, unit } = rule;
  const version = density ? DENSITY_CALC_VERSION : LOT_AREA_CALC_VERSION;
  const passage = density
    ? densityDerivedPassage(
        numeric,
        unit,
        zone.code,
        quotation.evidenceId,
        zone.evidence.evidenceId,
      )
    : minLotAreaDerivedPassage(
        numeric,
        unit,
        zone.code,
        quotation.evidenceId,
        zone.evidence.evidenceId,
      );
  const method = density
    ? `1 dwelling unit per zone-designation-number acres (zone ${zone.code}): 1/${zone.code.replace(/\D+/g, '')} du/acre; rule ${version}`
    : `the zone designation number of ${zone.code} in acres; rule ${version}`;
  const evidence = computedItem(
    input.taskId,
    input.fieldId,
    quotation,
    {
      value: `${numeric} ${unit}`,
      normalizedValue: { numeric, unit },
      supportingPassage: passage,
      claimType: 'regulatory-standard',
      assumptions: [
        density
          ? `AE-zone pattern: 1 du per zone-designation-number acres (zone = ${zone.code})`
          : `AE-zone pattern: minimum lot area is the zone designation number in acres (zone = ${zone.code})`,
      ],
      calculationVersion: version,
    },
    { version, quotation: quotation.evidenceId, zone: zone.evidence.evidenceId, numeric, unit },
    `Deterministic rule ${version} over the quoted standard and the adopted zone code ${zone.code}.`,
  );
  return {
    kind: 'derived',
    derivation: {
      fieldId: input.fieldId,
      evidence,
      value: { kind: 'number', value: numeric },
      inputEvidenceIds: [quotation.evidenceId, zone.evidence.evidenceId].sort(),
      inputFieldIds: ['land_use.base_zoning_code'],
      method,
    },
  };
}

/** An ArcGIS area attribute: "Shape__Area: 537500.12", "SHAPE.AREA = 537500". */
const SHAPE_AREA = /^\s*shape(?:__|_|\.)area\s*[:=]\s*(.+?)\s*$/i;
const ACRE_UNITS = new Set(['acres', 'acre', 'ac']);

/**
 * The area a fact states, with its unit, when it states one explicitly:
 * "21,780 sq ft" in its value, or a bare number (or an ArcGIS
 * `Shape__Area: <number>` value) whose `normalizedValue` names the unit — an
 * ArcGIS area attribute carries no unit of its own, so the unit must be
 * stated. A bare number with no stated unit is not read here.
 */
export function statedArea(fact: ProposedFact): { value: number; unit: string } | null {
  const labeled = SHAPE_AREA.exec(fact.value);
  const number = parseNumberText(labeled !== null ? labeled[1]! : fact.value);
  if (number !== null) {
    const unit = fact.normalizedValue !== undefined ? areaUnitOf(fact.normalizedValue.unit) : null;
    return unit !== null && fact.normalizedValue!.numeric === number
      ? { value: number, unit }
      : null;
  }
  if (labeled !== null) return null;
  return parseAreaText(fact.value);
}

const roundAcres = (acres: number): number => {
  const scale = 10 ** ACRES_DECIMALS;
  return Math.round(acres * scale) / scale;
};

/** Acres from a stated area by the Lead's rule, or null when the unit is not an area. */
export function acresFromArea(area: { value: number; unit: string }): number | null {
  if (area.value < 0) return null;
  const converted = normalizeAreaToAcres(area.value, area.unit);
  return converted.kind === 'ok' ? roundAcres(converted.acres) : null;
}

/** Decimal places the first number of a text is written with. */
function writtenDecimals(text: string): number {
  return /\d(?:\.(\d+))?/.exec(text.replace(/,/g, ''))?.[1]?.length ?? 0;
}

function planAcreage(input: {
  taskId: string;
  fieldId: string;
  packet: ResearchPacket;
  adopted: readonly EvidenceItem[];
}): LeadDerivationPlan {
  const areas = input.adopted
    .filter((item) => isReading(item.fact))
    .map((item) => ({ item, area: statedArea(item.fact) }))
    .filter(
      (entry): entry is { item: EvidenceItem; area: { value: number; unit: string } } =>
        entry.area !== null && !ACRE_UNITS.has(entry.area.unit),
    )
    .sort((a, b) => byEvidenceId(a.item, b.item));
  if (areas.length === 0) return { kind: 'none' };
  const computed = areas.map((entry) => ({ ...entry, acres: acresFromArea(entry.area) }));
  const distinct = new Set(computed.map((entry) => entry.acres));
  if (distinct.has(null) || distinct.size > 1) {
    return {
      kind: 'refused',
      reason: `the cited areas give ${distinct.size} different acreages; the disagreement is not compiled`,
    };
  }
  const { item, area, acres } = computed[0]!;
  // The packet's own reading, when it is an area, must agree with the
  // conversion to the precision it was written with.
  const stated = input.packet.value !== undefined ? parseAreaText(input.packet.value) : null;
  if (stated !== null) {
    const statedAcres = normalizeAreaToAcres(stated.value, stated.unit);
    const slack = normalizeAreaToAcres(
      0.5 * 10 ** -writtenDecimals(input.packet.value!),
      stated.unit,
    );
    if (
      statedAcres.kind === 'ok' &&
      slack.kind === 'ok' &&
      Math.abs(statedAcres.acres - acres!) > slack.acres + 0.5 * 10 ** -ACRES_DECIMALS + 1e-9
    ) {
      return {
        kind: 'refused',
        reason: `the packet's value "${input.packet.value}" does not agree with ${acres} acres computed from the cited ${area.value} ${area.unit}`,
      };
    }
  }
  const method = `${area.value} ${area.unit} converted to acres (${SQUARE_FEET_PER_ACRE} sq ft per acre, ${UNITS_NORM_VERSION}), rounded to ${ACRES_DECIMALS} decimal places; rule ${LEAD_ACREAGE_CALC_VERSION}`;
  const evidence = computedItem(
    input.taskId,
    input.fieldId,
    item,
    {
      value: `${acres} acre`,
      normalizedValue: { numeric: acres!, unit: 'acre' },
      supportingPassage: acreagePassage(acres!, area, item.evidenceId),
      claimType: 'calculated-quantity',
      assumptions: [`the cited area is ${area.value} ${area.unit}`],
      calculationVersion: LEAD_ACREAGE_CALC_VERSION,
    },
    { version: LEAD_ACREAGE_CALC_VERSION, input: item.evidenceId, acres },
    `Deterministic unit conversion ${LEAD_ACREAGE_CALC_VERSION} of the cited area.`,
  );
  return {
    kind: 'derived',
    derivation: {
      fieldId: input.fieldId,
      evidence,
      value: { kind: 'number', value: acres! },
      inputEvidenceIds: [item.evidenceId],
      inputFieldIds: [],
      method,
    },
  };
}

function acreagePassage(
  acres: number,
  area: { value: number; unit: string },
  inputEvidenceId: string,
): string {
  return (
    `Gross acres ${acres} acre derived arithmetically: ${area.value} ${area.unit} converted to acres ` +
    `(${SQUARE_FEET_PER_ACRE} sq ft per acre), rounded to ${ACRES_DECIMALS} decimal places. ` +
    `Input evidence: ${inputEvidenceId}.`
  );
}

const NAMED_INPUT = /Input evidence: (\S+)\.$/;

/** The re-deriver's name for the acreage rule. */
export const ACREAGE_REDERIVER_NAME = 'lead-acreage-rederiver';

/**
 * The verifier's re-deriver for a computed parcel.gross_acres: it re-reads
 * the stated area from the stored evidence item the computed fact names (and
 * cites), then re-runs the conversion.
 */
export function acreageRederiver(): DerivationRederiver {
  return {
    name: ACREAGE_REDERIVER_NAME,
    version: LEAD_ACREAGE_CALC_VERSION,
    recompute({ fieldId, fact, evidence }) {
      if (
        fieldId !== 'parcel.gross_acres' ||
        fact.derivation !== 'arithmetic-from-cited-inputs' ||
        fact.calculationVersion !== LEAD_ACREAGE_CALC_VERSION
      ) {
        return { outcome: 'not-mine' };
      }
      const unconfirmed = (reason: string) => ({ outcome: 'inputs-unconfirmed' as const, reason });
      const named = NAMED_INPUT.exec(fact.supportingPassage)?.[1];
      const item = evidence.find(
        (entry) =>
          entry.evidenceId === named &&
          entry.subjectId === 'parcel.gross_acres' &&
          isReading(entry.fact),
      );
      if (item === undefined) {
        return unconfirmed('the computed acreage does not name a stored area it reads');
      }
      if (
        item.fact.sourceId !== fact.sourceId ||
        item.fact.supportingLocator !== fact.supportingLocator
      ) {
        return unconfirmed('the computed acreage does not cite the source and place of its area');
      }
      const area = statedArea(item.fact);
      if (area === null || ACRE_UNITS.has(area.unit)) {
        return unconfirmed(`the stored evidence ${item.evidenceId} states no convertible area`);
      }
      const acres = acresFromArea(area);
      if (acres === null) {
        return unconfirmed(`the stored area ${area.value} ${area.unit} cannot be converted`);
      }
      return {
        outcome: 'recomputed',
        value: `${acres} acre`,
        rule: `the acreage rule ${LEAD_ACREAGE_CALC_VERSION} (${area.value} ${area.unit} to acres, ${ACRES_DECIMALS} decimal places)`,
        inputEvidenceIds: [item.evidenceId],
      };
    },
  };
}

/** The Lead run's re-deriver: density, minimum lot area, and acreage. */
export const LEAD_REDERIVER_NAME = 'lead-derivation-rederiver';

export function leadRederiver(): DerivationRederiver {
  const rules = [deterministicDensityRederiver(), minLotAreaRederiver(), acreageRederiver()];
  return {
    name: LEAD_REDERIVER_NAME,
    version: rules.map((rule) => rule.version).join('+'),
    recompute(request) {
      for (const rule of rules) {
        const outcome = rule.recompute(request);
        if (outcome.outcome !== 'not-mine') return outcome;
      }
      return { outcome: 'not-mine' };
    },
  };
}
