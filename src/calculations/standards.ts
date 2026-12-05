/**
 * PB-033: deterministic arithmetic for development-standards fields.
 *
 * Pure functions; no network, no model, no clock.
 *
 * PB-040 owns the field-coverage integration that calls these functions and
 * produces ProposedFact records. These functions are the arithmetic only.
 */

import { floorWhole } from './units.js';

/**
 * Maximum residential unit count from density and gross acreage.
 * Floors to an integer (fractional units cannot be built), treating a product
 * within floating-point error of a whole number as that number.
 */
export function calcMaxUnits(densityUnitsPerAcre: number, grossAcres: number): number {
  if (densityUnitsPerAcre < 0 || grossAcres < 0) {
    throw new RangeError(
      `calcMaxUnits: inputs must be non-negative (density=${densityUnitsPerAcre}, acres=${grossAcres})`,
    );
  }
  return floorWhole(densityUnitsPerAcre * grossAcres);
}

/**
 * Maximum gross floor area in square feet from FAR and lot area.
 * Floors to nearest integer square foot.
 */
export function calcBuildableArea(far: number, lotSqft: number): number {
  if (far < 0 || lotSqft < 0) {
    throw new RangeError(
      `calcBuildableArea: inputs must be non-negative (far=${far}, lotSqft=${lotSqft})`,
    );
  }
  return floorWhole(far * lotSqft);
}
