/**
 * Comparison-only identity rules for parcel numbers (APNs) and jurisdiction
 * names (code review fix).
 *
 * Every stage that asks "is this the same parcel?" or "is this the same
 * jurisdiction?" uses these, so the same thing spelled two ways compares
 * equal everywhere and the rules cannot drift apart between stages. Nothing
 * here rewrites a stored value: raw APNs and names stay verbatim in facts,
 * evidence, and artifacts; only the comparison sees the canonical form.
 *
 * Lives under schemas/ because a schema refinement (PB-030's assignment
 * check) uses it, and schemas import nothing outside schemas/.
 */

// ─── APNs ────────────────────────────────────────────────────────────────────

/**
 * The canonical comparison form of an assessor parcel number: ASCII letters
 * and digits only, uppercased. "0123-456-789", "0123 456 789", "0123.456.789",
 * and "012-345-6789" all become "0123456789" — counties print the same digits
 * with different separator positions, and the separators carry no identity.
 *
 * Leading zeros are deliberately kept. They are significant digits of the
 * book/page number in fixed-width APN schemes, so "0123456789" and
 * "123456789" may be different parcels (or a spreadsheet that ate a zero);
 * the stage cannot tell which, and treating them as different only costs a
 * refusal a person can review, whereas merging them could accept evidence
 * about the wrong parcel.
 */
export function canonicalApn(apn: string): string {
  return apn.replace(/[^a-z0-9]/gi, '').toUpperCase();
}

/** The same parcel number, ignoring separators and case; an empty APN matches nothing. */
export function sameApn(a: string, b: string): boolean {
  const canon = canonicalApn(a);
  return canon !== '' && canon === canonicalApn(b);
}

// ─── Jurisdiction names ──────────────────────────────────────────────────────

/** A declared level as the schemas spell it; only city and county carry identity here. */
export type DeclaredLevel = 'city' | 'county' | 'state' | 'federal' | 'other' | null | undefined;

export type JurisdictionIdentity = {
  /** The place name with labels, state qualifier, case, and spacing removed. */
  base: string;
  /** City or county, from the name's own label first, else the declared level. */
  level: 'city' | 'county' | null;
  /** Whether the name's own text says "county" ("Fresno County", "County of Fresno", "Fresno Co."). */
  countyLabeled: boolean;
};

const COUNTY_PREFIX = /^county\s+of\s+/;
const PLACE_PREFIX = /^(?:city|town)\s+of\s+/;
// "Fresno County", "Fresno Co.", "Fresno Co", "Fresno Cnty".
const COUNTY_SUFFIX = /\s+(?:county|co\.?|cnty\.?)$/;
// An index-style inversion: "Fresno, County of".
const INVERTED_LABEL = /^(?:city|town|county)\s+of$/;

/**
 * Parse a jurisdiction name into its comparison identity. Rules, in order:
 * - trim, lowercase, collapse whitespace;
 * - the name is the first comma-separated part, so a state or other
 *   qualifier ("Fresno County, CA", "fresno county, california") is
 *   dropped — except the inverted label "Fresno, County of", which is
 *   read back as "County of Fresno";
 * - "County of X" / "X County" / "X Co." / "X Cnty" mark a county;
 *   "City of X" / "Town of X" mark a city; the label is removed from base;
 * - with no label, the declared level (city or county) is used, if any.
 */
export function jurisdictionIdentity(name: string, declared?: DeclaredLevel): JurisdictionIdentity {
  const parts = name.trim().toLowerCase().replace(/\s+/g, ' ').split(',');
  let text = parts[0]!.trim();
  const second = parts[1]?.trim();
  if (second !== undefined && INVERTED_LABEL.test(second)) text = `${second} ${text}`;

  let label: 'city' | 'county' | null = null;
  if (COUNTY_PREFIX.test(text)) {
    label = 'county';
    text = text.replace(COUNTY_PREFIX, '');
  } else if (PLACE_PREFIX.test(text)) {
    label = 'city';
    text = text.replace(PLACE_PREFIX, '');
  } else if (COUNTY_SUFFIX.test(text)) {
    label = 'county';
    text = text.replace(COUNTY_SUFFIX, '');
  }
  const declaredLevel = declared === 'city' || declared === 'county' ? declared : null;
  return {
    base: text.trim(),
    level: label ?? declaredLevel,
    countyLabeled: label === 'county',
  };
}

export type JurisdictionRef = string | { name: string; level?: DeclaredLevel };

const identityOf = (ref: JurisdictionRef): JurisdictionIdentity =>
  typeof ref === 'string' ? jurisdictionIdentity(ref) : jurisdictionIdentity(ref.name, ref.level);

/**
 * Whether two jurisdiction references name the same jurisdiction.
 * The place names must match after jurisdictionIdentity's rules, and:
 * - when both sides have a level (labeled or declared), the levels must be
 *   equal, so the city of Fresno is never the County of Fresno;
 * - when a side has no level at all (a bare, undeclared "Fresno"), it is
 *   read as a place name: it matches a city or a declared-only county with
 *   the same name (as plain text equality always did), but never a name
 *   whose own text says "county" — "Fresno" and "Fresno County" stay
 *   distinguishable.
 */
export function sameJurisdiction(a: JurisdictionRef, b: JurisdictionRef): boolean {
  const x = identityOf(a);
  const y = identityOf(b);
  if (x.base === '' || x.base !== y.base) return false;
  if (x.level !== null && y.level !== null) return x.level === y.level;
  if (x.level === null && y.level === null) return true;
  return !(x.level === null ? y : x).countyLabeled;
}

/**
 * A grouping key for names whose level is declared: two declared-level
 * references with equal keys are sameJurisdiction. Undeclared, unlabeled
 * names key with an empty level and so group only with each other.
 */
export function jurisdictionKey(name: string, declared?: DeclaredLevel): string {
  const { base, level } = jurisdictionIdentity(name, declared);
  return `${level ?? ''}\u0000${base}`;
}
