/**
 * PB-033: deterministic arithmetic for development-standards fields.
 *
 * Pure functions; no network, no model, no clock.
 *
 * PB-040 owns the field-coverage integration that calls these functions and
 * produces ProposedFact records. These functions are the arithmetic only.
 */

/**
 * Maximum residential unit count from density and gross acreage.
 * Floors to nearest integer; fractional units cannot be built.
 */
export function calcMaxUnits(densityUnitsPerAcre: number, grossAcres: number): number {
  if (densityUnitsPerAcre < 0 || grossAcres < 0) {
    throw new RangeError(
      `calcMaxUnits: inputs must be non-negative (density=${densityUnitsPerAcre}, acres=${grossAcres})`,
    );
  }
  return Math.floor(densityUnitsPerAcre * grossAcres);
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
  return Math.floor(far * lotSqft);
}
