/**
 * The Lead's computed values (lead-derivations.ts) and the re-derivers that
 * verify them, over hand-built stored evidence. Pure: no workspace, no
 * model.
 */
import { describe, expect, it } from 'vitest';
import type { EvidenceItem, ProposedFact } from '../../src/schemas/evidence.js';
import type { ResearchPacket } from '../../src/schemas/research-packet.js';
import {
  acreageRederiver,
  leadRederiver,
  planLeadDerivation,
  statedArea,
} from '../../src/orchestration/lead-derivations.js';
import {
  deterministicDensityRederiver,
  minLotAreaRederiver,
} from '../../src/orchestration/standards-stage.js';
import { readAdoptedValue, readFieldReading } from '../../src/evidence/finding-rules.js';

const TASK = 'lead-derivations';
const TEMPLATE = '1 DU/based upon zone designation, as in 1/20 or 1/640';

const fact = (
  overrides: Partial<ProposedFact> & { factId: string; value: string },
): ProposedFact => ({
  supportingPassage: overrides.value,
  supportingLocator: 'doc;line:1',
  sourceId: 'source-1',
  claimType: 'document-extract',
  derivation: 'direct-source-quotation',
  ...overrides,
});
const item = (evidenceId: string, subjectId: string, stated: ProposedFact): EvidenceItem => ({
  evidenceId,
  subjectId,
  fact: stated,
  confidence: 'high',
  confidenceRationale: 'test',
  recordedAt: '2026-11-21',
});
const packet = (value: string) => ({ value }) as unknown as ResearchPacket;

const zone = (value: string, id = 'evidence-zone') =>
  item(
    id,
    'land_use.base_zoning_code',
    fact({ factId: `fact-${id}`, value, supportingLocator: 'doc;line:3' }),
  );

describe('Lead derivations', () => {
  it('computes min_lot_area from the zone code and re-derives it from the named inputs', () => {
    const quotation = item(
      'evidence-q',
      'standards.min_lot_area',
      fact({ factId: 'q', value: TEMPLATE }),
    );
    const zoning = zone('AE-20');
    const plan = planLeadDerivation({
      taskId: TASK,
      fieldId: 'standards.min_lot_area',
      packet: packet(TEMPLATE),
      adopted: [quotation],
      zone: { code: 'AE-20', evidence: zoning },
    });
    expect(plan.kind).toBe('derived');
    if (plan.kind !== 'derived') return;
    expect(plan.derivation.value).toEqual({ kind: 'number', value: 20 });
    expect(plan.derivation.inputFieldIds).toEqual(['land_use.base_zoning_code']);
    const evidence = [quotation, zoning, plan.derivation.evidence];
    const recomputed = minLotAreaRederiver().recompute({
      fieldId: 'standards.min_lot_area',
      fact: plan.derivation.evidence.fact,
      evidence,
    });
    expect(recomputed).toMatchObject({ outcome: 'recomputed', value: '20 acre' });
    // The composite re-deriver routes it the same way.
    expect(
      leadRederiver().recompute({
        fieldId: 'standards.min_lot_area',
        fact: plan.derivation.evidence.fact,
        evidence,
      }),
    ).toMatchObject({ outcome: 'recomputed', value: '20 acre' });
    // Without its named zone code, the input cannot be confirmed.
    expect(
      minLotAreaRederiver().recompute({
        fieldId: 'standards.min_lot_area',
        fact: plan.derivation.evidence.fact,
        evidence: [quotation],
      }),
    ).toMatchObject({ outcome: 'inputs-unconfirmed' });
  });

  it('reads a row that states its own number as stated, not by the zone rule', () => {
    const stated = item(
      'evidence-q',
      'standards.min_lot_area',
      fact({ factId: 'q', value: '20 acres' }),
    );
    expect(
      planLeadDerivation({
        taskId: TASK,
        fieldId: 'standards.min_lot_area',
        packet: packet('20 acres'),
        adopted: [stated],
        zone: { code: 'AE20', evidence: zone('AE20') },
      }),
    ).toEqual({ kind: 'none' });
  });

  it('density: a named zone code is read alone, and AE20 and AE-20 are one stored code', () => {
    const quotation = item(
      'evidence-q',
      'standards.max_density',
      fact({ factId: 'q', value: TEMPLATE }),
    );
    const plan = planLeadDerivation({
      taskId: TASK,
      fieldId: 'standards.max_density',
      packet: packet(TEMPLATE),
      adopted: [quotation],
      zone: { code: 'AE20', evidence: zone('AE20') },
    });
    if (plan.kind !== 'derived') throw new Error('expected a derivation');
    const rederiver = deterministicDensityRederiver();
    // A different, earlier attempt's code is stored too; the named one is read.
    const evidence = [
      quotation,
      zone('AE20'),
      zone('AE40', 'evidence-old'),
      plan.derivation.evidence,
    ];
    expect(
      rederiver.recompute({
        fieldId: 'standards.max_density',
        fact: plan.derivation.evidence.fact,
        evidence,
      }),
    ).toMatchObject({
      outcome: 'recomputed',
      value: '0.05 du/acre',
      inputEvidenceIds: ['evidence-q', 'evidence-zone'],
    });
    // A PB-033 passage names no zone code: the store-wide rule reads codes
    // written two ways as one code.
    const unnamed = {
      ...plan.derivation.evidence.fact,
      supportingPassage: `Density 0.05 du/acre derived arithmetically. Source quotation evidence: evidence-q.`,
    };
    expect(
      rederiver.recompute({
        fieldId: 'standards.max_density',
        fact: unnamed,
        evidence: [quotation, zone('AE20'), zone('AE-20', 'evidence-zone-2')],
      }),
    ).toMatchObject({ outcome: 'recomputed', value: '0.05 du/acre' });
  });

  it('acreage: converts a stated square-feet area and re-derives it', () => {
    const area = item(
      'evidence-area',
      'parcel.gross_acres',
      fact({
        factId: 'a',
        value: '21,780 sq ft',
        derivation: 'source-extracted-value',
        supportingPassage: 'Lot area: 21,780 sq ft',
      }),
    );
    const plan = planLeadDerivation({
      taskId: TASK,
      fieldId: 'parcel.gross_acres',
      packet: packet('0.5'),
      adopted: [area],
      zone: undefined,
    });
    if (plan.kind !== 'derived') throw new Error('expected a derivation');
    expect(plan.derivation.value).toEqual({ kind: 'number', value: 0.5 });
    expect(plan.derivation.inputFieldIds).toEqual([]);
    const rederiver = acreageRederiver();
    expect(
      rederiver.recompute({
        fieldId: 'parcel.gross_acres',
        fact: plan.derivation.evidence.fact,
        evidence: [area, plan.derivation.evidence],
      }),
    ).toMatchObject({ outcome: 'recomputed', value: '0.5 acre' });
    // The named area is gone: unconfirmed, never guessed.
    expect(
      rederiver.recompute({
        fieldId: 'parcel.gross_acres',
        fact: plan.derivation.evidence.fact,
        evidence: [plan.derivation.evidence],
      }),
    ).toMatchObject({ outcome: 'inputs-unconfirmed' });
    // An acreage stated in acres is read as stated.
    const acres = item(
      'evidence-acres',
      'parcel.gross_acres',
      fact({ factId: 'b', value: '0.5 acres' }),
    );
    expect(
      planLeadDerivation({
        taskId: TASK,
        fieldId: 'parcel.gross_acres',
        packet: packet('0.5'),
        adopted: [acres],
        zone: undefined,
      }),
    ).toEqual({ kind: 'none' });
  });

  it('reads an ArcGIS Shape__Area only with a stated unit', () => {
    expect(statedArea(fact({ factId: 'x', value: 'Shape__Area: 537500.5' }))).toBeNull();
    expect(
      statedArea(
        fact({
          factId: 'x',
          value: 'Shape__Area: 537500.5',
          normalizedValue: { numeric: 537500.5, unit: 'sq ft' },
        }),
      ),
    ).toEqual({ value: 537500.5, unit: 'sq ft' });
    expect(
      statedArea(
        fact({
          factId: 'x',
          value: '537500.5',
          normalizedValue: { numeric: 537500.5, unit: 'SF' },
        }),
      ),
    ).toEqual({ value: 537500.5, unit: 'sq ft' });
    // A normalized number that is not the stated number is not trusted.
    expect(
      statedArea(
        fact({ factId: 'x', value: '537500.5', normalizedValue: { numeric: 12.3, unit: 'sq ft' } }),
      ),
    ).toBeNull();
    expect(statedArea(fact({ factId: 'x', value: '1 ha' }))).toEqual({ value: 1, unit: 'ha' });
  });

  it('types an empty list only where the Lead opts in', () => {
    expect(readAdoptedValue('list', '[]')).toEqual({
      refused: 'the reading is not a JSON list of values',
    });
    expect(
      readFieldReading('land_use.overlay_zones', '[]', undefined, { allowEmptyList: true }),
    ).toEqual({
      kind: 'list',
      value: [],
    });
  });
});
