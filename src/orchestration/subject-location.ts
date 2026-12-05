/**
 * PB-024: deterministic subject-location normalization and evidence-ready
 * jurisdiction resolution.
 *
 * Two independent halves, both scoped to the saved task's validated request:
 *
 * 1. Normalization turns the supplied subject address into components using
 *    fixed, documented rules. Missing components stay null — normalization
 *    never invents values — and the original subject is preserved verbatim
 *    beside the normalized representation.
 * 2. Resolution names the city, county, and likely permitting jurisdiction
 *    only when a deterministic supplied-data rule or an injected
 *    authoritative resolver supports it. Ambiguous matches, conflicts, and
 *    misses are preserved as explicit outcomes; nothing is silently chosen.
 *    Geocoding-style confidence alone is never treated as proof of parcel or
 *    jurisdiction identity — resolver results stay caveated proposals.
 *
 * Outputs are source-linked proposals in PB-021's evidence vocabulary,
 * scoped to the task's requested catalog fields. They are proposals only:
 * storing them never marks a field verified or completed, and nothing here
 * updates coverage or exports a research result.
 *
 * No network access happens anywhere: resolvers are injected adapters, and
 * tests/demo use a deterministic synthetic fixture gazetteer.
 */
import { z } from 'zod';
import { IsoDate, Id, Jurisdiction } from '../schemas/project-input.js';
import {
  AuthorityClassification,
  SourceRecord,
  ProposedFact,
  EvidenceItem,
  type ClaimType,
  type DerivationMethod,
} from '../schemas/evidence.js';
import { RequestId, type ResearchRequest } from '../schemas/research-request.js';
import { sameJurisdiction } from '../schemas/place-identity.js';
import {
  artifactHash,
  canonicalJson,
  describeError,
  publishArtifactOnce,
  readHashBoundArtifact,
  readTaskContext,
} from './task-artifacts.js';
import { SourceExportMetadata, evidenceRecordId } from '../evidence/store.js';

/**
 * Full state/territory names mapped to their USPS codes — the single source
 * of truth for US place recognition. A declared full name ("California") is
 * the same state as its code ("CA"); the accepted two-letter code set is
 * derived from this table's values below, so the two can never drift apart.
 */
export const US_STATE_NAMES: Readonly<Record<string, string>> = {
  alabama: 'AL',
  alaska: 'AK',
  arizona: 'AZ',
  arkansas: 'AR',
  california: 'CA',
  colorado: 'CO',
  connecticut: 'CT',
  delaware: 'DE',
  florida: 'FL',
  georgia: 'GA',
  hawaii: 'HI',
  idaho: 'ID',
  illinois: 'IL',
  indiana: 'IN',
  iowa: 'IA',
  kansas: 'KS',
  kentucky: 'KY',
  louisiana: 'LA',
  maine: 'ME',
  maryland: 'MD',
  massachusetts: 'MA',
  michigan: 'MI',
  minnesota: 'MN',
  mississippi: 'MS',
  missouri: 'MO',
  montana: 'MT',
  nebraska: 'NE',
  nevada: 'NV',
  'new hampshire': 'NH',
  'new jersey': 'NJ',
  'new mexico': 'NM',
  'new york': 'NY',
  'north carolina': 'NC',
  'north dakota': 'ND',
  ohio: 'OH',
  oklahoma: 'OK',
  oregon: 'OR',
  pennsylvania: 'PA',
  'rhode island': 'RI',
  'south carolina': 'SC',
  'south dakota': 'SD',
  tennessee: 'TN',
  texas: 'TX',
  utah: 'UT',
  vermont: 'VT',
  virginia: 'VA',
  washington: 'WA',
  'west virginia': 'WV',
  wisconsin: 'WI',
  wyoming: 'WY',
  'district of columbia': 'DC',
  'puerto rico': 'PR',
  'us virgin islands': 'VI',
  'virgin islands': 'VI',
  guam: 'GU',
  'northern mariana islands': 'MP',
  'mariana islands': 'MP',
  'american samoa': 'AS',
};

/** USPS two-letter codes accepted by the address-shape rule, derived from the
 * names table above so the code set and the name table cannot drift apart. */
export const USPS_STATE_CODES: readonly string[] = [...new Set(Object.values(US_STATE_NAMES))];

/**
 * Best-effort mapping of a supplied state (two-letter code, full name, or
 * the jurisdiction-style "US-CA" form this repository's own Jurisdiction
 * vocabulary documents) to its USPS code; null when the value maps to no US
 * state or territory, which includes foreign and misspelled names.
 */
export function toStateCode(state: string): string | null {
  const value = collapse(state).replace(/^US-/i, '');
  if (/^[A-Za-z]{2}$/.test(value)) {
    const code = value.toUpperCase();
    return inStateSet(code) ? code : null;
  }
  return US_STATE_NAMES[value.toLowerCase()] ?? null;
}

/** Full street-suffix names canonicalized to their USPS abbreviations.
 * Abbreviations are never expanded the other way: "St" could be Saint. */
export const STREET_SUFFIX_CANON: Readonly<Record<string, string>> = {
  street: 'St',
  avenue: 'Ave',
  boulevard: 'Blvd',
  road: 'Rd',
  drive: 'Dr',
  lane: 'Ln',
  court: 'Ct',
  circle: 'Cir',
  place: 'Pl',
  terrace: 'Terr',
  parkway: 'Pkwy',
  highway: 'Hwy',
  trail: 'Trl',
  square: 'Sq',
};
const DIRECTIONALS: Readonly<Record<string, string>> = {
  north: 'N',
  south: 'S',
  east: 'E',
  west: 'W',
};

export const AddressComponents = z.strictObject({
  streetLine: z.string().min(1).nullable(),
  unit: z.string().min(1).nullable(),
  city: z.string().min(1).nullable(),
  state: z.string().min(1).nullable(),
  postalCode: z.string().min(1).nullable(),
});
export type AddressComponents = z.infer<typeof AddressComponents>;

export type NormalizedAddress = {
  components: AddressComponents;
  /** Recombined single-line form of the normalized components. */
  normalizedLine: string | null;
  appliedRules: string[];
  caveats: string[];
};

const collapse = (value: string): string => value.trim().replace(/\s+/g, ' ');

/** Strips a leading "City of "/"Town of " label; deterministic, nothing else. */
export function stripPlacePrefix(name: string): string {
  return collapse(name.replace(/^(city|town)\s+of\s+/i, ''));
}

const UNIT_SHAPE = /^(?:#\s*(.+)|(?:unit|apt|apartment|suite|ste)\s+(.+))$/i;
const STATE_ZIP_SHAPE = /^([A-Za-z]{2})\s+(\d{5}(?:-\d{4})?)$/;
const ZIP_SHAPE = /^\d{5}(?:-\d{4})?$/;

/**
 * Normalize one supplied address line. The recognized shape is the common
 * US `street[, unit][, city][, STATE][, ZIP]` line; anything else is kept
 * whole in streetLine (single token) or preserved only in the original
 * (unanchorable remainders), with a caveat. No lookup table, no delivery
 * validation, no invented components.
 */
export function normalizeAddressLine(address: string): NormalizedAddress {
  const appliedRules: string[] = [];
  const caveats: string[] = [];
  const collapsed = collapse(address);
  const tokens = collapsed
    .split(',')
    .map(collapse)
    .filter((token) => token.length > 0);
  let streetLine: string | null = null;
  let unit: string | null = null;
  let city: string | null = null;
  let state: string | null = null;
  let postalCode: string | null = null;
  if (tokens.length === 0) {
    return {
      components: { streetLine: null, unit: null, city: null, state: null, postalCode: null },
      normalizedLine: null,
      appliedRules,
      caveats: ['The supplied address is blank; nothing was normalized.'],
    };
  }
  // Trailing anchor pass: the line's tail is consumed greedily from the end
  // while tokens keep matching anchor shapes — "ST 99999" in one token, then
  // a lone ZIP or a lone state code before it — so the canonical comma forms
  // "City, ST 99999", "City, ST, ZIP", and "Washington, DC, 20001" all
  // anchor with the city still in the city position.
  let rest = tokens;
  let anchored = false;
  const consumeAnchor = (token: string): boolean => {
    const stateZip = STATE_ZIP_SHAPE.exec(token);
    if (stateZip && inStateSet(stateZip[1]!) && state === null && postalCode === null) {
      state = stateZip[1]!.toUpperCase();
      postalCode = stateZip[2]!;
      appliedRules.push(`trailing token "${token}" parsed as state ${state} + postal code`);
      return true;
    }
    if (ZIP_SHAPE.test(token) && postalCode === null) {
      postalCode = token;
      appliedRules.push(`trailing token "${token}" parsed as a postal code`);
      return true;
    }
    const nameCode = US_STATE_NAMES[token.toLowerCase()];
    // A full state name anchors when a plausible city (or street+city)
    // remains: "Riverside, California, 92501" and "100 Main St, Riverside,
    // California, 92501" anchor, but the city-name form "100 Main St, New
    // York" keeps "New York" as an explicit caveat instead of silently
    // consuming it as the state.
    const nameCanAnchor =
      nameCode !== undefined &&
      state === null &&
      (rest.length >= 3 || (rest.length === 2 && !/^[0-9]/.test(rest[0]!)));
    if (nameCanAnchor) {
      state = nameCode!;
      appliedRules.push(`trailing token "${token}" parsed as state ${state}`);
      return true;
    }
    if (inStateSet(token) && state === null) {
      state = token.toUpperCase();
      appliedRules.push(`trailing token "${token}" parsed as state ${state}`);
      return true;
    }
    return false;
  };
  while (rest.length > 0 && consumeAnchor(rest[rest.length - 1]!)) {
    rest = rest.slice(0, -1);
    anchored = true;
  }
  if (rest.length === 0) {
    caveats.push('No street line was present before the trailing anchor.');
  } else {
    // A leading unit designator ("Apt 4, 100 Main St, ...") is extracted
    // before the street line so the street keeps its slot.
    let body = rest;
    if (UNIT_SHAPE.exec(body[0]!)) {
      unit = collapse(body[0]!);
      appliedRules.push(`leading token "${unit}" parsed as unit`);
      body = body.slice(1);
    }
    if (body.length === 0) {
      caveats.push('No street line followed the unit designator.');
    } else {
      // A single pre-anchor token that is not house-number-prefixed is a
      // place name ("West Hollywood, CA 90069"), not a street line: it
      // becomes the city, with a caveat saying so, instead of inventing a
      // street.
      const cityOnly = anchored && body.length === 1 && !/^[0-9]/.test(body[0]!);
      if (cityOnly) {
        city = body[0]!;
        caveats.push(
          `No house-number-prefixed street line was recognized; the single pre-anchor token was taken as the city ("${city}").`,
        );
      } else {
        streetLine = body[0]!;
      }
      // Between the street line and the anchor, unit tokens are extracted
      // (the designator is preserved verbatim) and the LAST remaining token
      // is the city: US ordering puts the city right before the state/postal
      // anchor, so an intermediate token (an occupant or county line) must
      // never displace it. Anything left over is an explicit caveat, never a
      // guessed component.
      const remainders: string[] = [];
      for (const token of body.slice(1)) {
        const unitMatch = UNIT_SHAPE.exec(token);
        if (unitMatch && unit === null) {
          unit = collapse(token);
          appliedRules.push(`token "${token}" parsed as unit "${unit}"`);
        } else {
          remainders.push(token);
        }
      }
      if (!cityOnly && anchored && remainders.length > 0) {
        city = remainders[remainders.length - 1]!;
        if (remainders.length > 1)
          appliedRules.push(
            `token "${city}" parsed as the city (last remainder before the trailing anchor)`,
          );
      }
      for (const token of anchored && !cityOnly ? remainders.slice(0, -1) : remainders) {
        caveats.push(
          `Address remainder "${token}" could not be anchored to the recognized shape; it is preserved only in the original.`,
        );
      }
    }
  }
  if (streetLine !== null) streetLine = canonicalizeStreetLine(streetLine, appliedRules);
  const components: AddressComponents = {
    streetLine,
    unit,
    city,
    state,
    postalCode,
  };
  // Recombine as a US single line: the postal code attaches to the state
  // with a space, everything else joins with ", ".
  const tail =
    components.state !== null && components.postalCode !== null
      ? `${components.state} ${components.postalCode}`
      : (components.state ?? components.postalCode);
  const parts = [components.streetLine, components.unit, components.city, tail].filter(
    (part): part is string => part !== null,
  );
  return {
    components,
    normalizedLine: parts.length ? parts.join(', ') : null,
    appliedRules,
    caveats,
  };
}

function inStateSet(code: string): boolean {
  return USPS_STATE_CODES.includes(code.toUpperCase());
}

/**
 * Canonicalize one street line's directional and final suffix. A directional
 * is canonicalized leading ("North Main St"), after a house number
 * ("100 North Main St"), or trailing ("Main St North"); a full-name suffix
 * is canonicalized to its USPS abbreviation. Abbreviations are never
 * expanded the other way.
 */
function canonicalizeStreetLine(line: string, appliedRules: string[]): string {
  const words = line.split(' ');
  if (words.length >= 2) {
    const directionalAt = (index: number): boolean => {
      const word = words[index]!;
      const replacement = DIRECTIONALS[word.toLowerCase()];
      if (!replacement) return false;
      words[index] = replacement;
      appliedRules.push(`directional "${word}" canonicalized to "${replacement}"`);
      return true;
    };
    if (!directionalAt(0) && words.length >= 3 && /^[0-9]/.test(words[0]!)) directionalAt(1);
    // A trailing directional ("Main St North") is canonicalized first, so the
    // suffix table still sees the real suffix word ("100 Main Street North"
    // becomes "100 Main St N", not "100 Main Street N").
    let trailingDirectional = false;
    if (DIRECTIONALS[words[words.length - 1]!.toLowerCase()]) {
      directionalAt(words.length - 1);
      trailingDirectional = true;
    }
    const suffixIndex =
      trailingDirectional && words.length >= 2 ? words.length - 2 : words.length - 1;
    const suffixWord = words[suffixIndex]!;
    const suffix = STREET_SUFFIX_CANON[suffixWord.toLowerCase()];
    if (suffix) {
      words[suffixIndex] = suffix;
      appliedRules.push(`street suffix "${suffixWord}" canonicalized to "${suffix}"`);
    }
  }
  return words.join(' ');
}

/** Source metadata a resolver adapter supplies; converted into SourceRecord + export metadata. */
export const ResolverSource = z.strictObject({
  citation: z.string().trim().min(1).max(2048),
  publisher: z.string().trim().min(1).max(256),
  url: z.string().url().optional(),
  authority: AuthorityClassification,
  jurisdiction: Jurisdiction.optional(),
  asOf: IsoDate.optional(),
  outputSource: z.strictObject({
    sourceType: z.string().trim().min(1),
    title: z.string().trim().min(1),
    locator: z.string().trim().min(1),
    primary: z.boolean(),
  }),
  /**
   * Which resolution aspects this source actually supports, so multi-source
   * adapters keep per-aspect provenance instead of every proposal citing the
   * first source. Omitted means the source supports all three aspects.
   */
  aspects: z.array(z.enum(['city', 'county', 'permittingJurisdiction'])).optional(),
});
export type ResolverSource = z.infer<typeof ResolverSource>;

export const ResolverConflict = z.strictObject({
  aspect: z.string().min(1),
  values: z.array(z.string().min(1)).min(2),
  description: z.string().min(1),
});
export type ResolverConflict = z.infer<typeof ResolverConflict>;

export const ResolverOutcome = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('resolved'),
    city: z.string().trim().min(1).nullable(),
    county: z.string().trim().min(1).nullable(),
    state: z.string().trim().min(1).nullable(),
    permittingJurisdiction: z
      .strictObject({ name: Jurisdiction, level: z.enum(['city', 'county', 'other']) })
      .nullable(),
    confidence: z.enum(['low', 'medium', 'high']),
    caveat: z.string().max(2048).nullable().default(null),
    conflicts: z.array(ResolverConflict).default([]),
    sources: z.array(ResolverSource).min(1),
  }),
  z.strictObject({
    status: z.literal('ambiguous'),
    candidates: z
      .array(
        z.strictObject({
          value: z.string().trim().min(1),
          level: z.enum(['city', 'county', 'other']).nullable(),
          note: z.string().max(2048).default(''),
        }),
      )
      .min(2),
    caveat: z.string().max(2048).nullable().default(null),
    sources: z.array(ResolverSource).default([]),
  }),
  z.strictObject({
    status: z.literal('not-found'),
    caveat: z.string().max(2048).nullable().default(null),
    sources: z.array(ResolverSource).default([]),
  }),
  z.strictObject({
    status: z.literal('unavailable'),
    reason: z.string().min(1),
  }),
]);
export type ResolverOutcome = z.infer<typeof ResolverOutcome>;

export type ResolverQuery = {
  apn: string | null;
  city: string | null;
  county: string | null;
  state: string | null;
  coordinates: { lat: number; lon: number } | null;
};

/**
 * The authoritative-source boundary. Adapters answer for one place query;
 * they must be deterministic and must never be given, or return, anything
 * that requires live network access inside this repository's tests.
 */
export interface JurisdictionResolver {
  readonly name: string;
  readonly version: string;
  resolve(query: ResolverQuery): Promise<unknown>;
}

export const AspectResolution = z.strictObject({
  aspect: z.enum(['city', 'county', 'permittingJurisdiction']),
  outcome: z.enum(['resolved', 'ambiguous', 'conflicted', 'not-found', 'unavailable']),
  value: z.string().min(1).nullable(),
  level: z.enum(['city', 'county', 'other']).nullable(),
  basis: z.enum(['supplied-data-rule', 'resolver', 'none']).nullable(),
  sourceIds: z.array(Id).default([]),
  candidates: z.array(
    z.strictObject({
      value: z.string().min(1),
      level: z.enum(['city', 'county', 'other']).nullable(),
      note: z.string().max(2048).default(''),
    }),
  ),
  caveats: z.array(z.string()),
});
export type AspectResolution = z.infer<typeof AspectResolution>;

export const SubjectLocationResult = z.strictObject({
  /** The validated request subject, byte-for-byte as saved. */
  originalSubject: z.record(z.string(), z.json()),
  components: AddressComponents.nullable(),
  normalizedAddressLine: z.string().nullable(),
  apn: z.string().nullable(),
  county: z.string().nullable(),
  state: z.string().nullable(),
  coordinates: z.strictObject({ lat: z.number(), lon: z.number() }).nullable(),
  appliedRules: z.array(z.string()),
  caveats: z.array(z.string()),
  conflicts: z.array(ResolverConflict),
  aspects: z.array(AspectResolution),
  /** Fields the proposals skipped because the task did not request them. */
  outOfScope: z.array(z.strictObject({ fieldId: Id, aspect: z.string(), reason: z.string() })),
  resolver: z.strictObject({ name: z.string(), version: z.string() }).nullable(),
});
export type SubjectLocationResult = z.infer<typeof SubjectLocationResult>;

export type SubjectLocationProposals = {
  taskId: string;
  sources: SourceRecord[];
  facts: ProposedFact[];
  evidence: EvidenceItem[];
  /** Explicit public metadata so a later PB-019 export can cite these sources. */
  exportSources: z.infer<typeof SourceExportMetadata>[];
};

export type SubjectLocationOutcome = {
  relativePath: string;
  path: string;
  repeated: boolean;
  result: SubjectLocationResult;
  /** PB-021-ready batch; callers store it explicitly via appendEvidence. */
  proposals: SubjectLocationProposals;
};

export interface SubjectLocationOptions {
  /** Authoritative adapter; omitted means supplied-data rules only. */
  resolver?: JurisdictionResolver;
  /**
   * Required retrieval date recorded on generated sources and hashed into
   * source identities. Required — not defaulted to the wall clock — so that
   * identical inputs and options always reproduce identical artifact bytes
   * and repeat-safe proposal batches, as every other Phase 3 stage does.
   */
  retrievedOn: IsoDate;
  /**
   * Injectable clock for the evidence records' recordedAt; defaults to the
   * retrieval date so runs stay deterministic unless a caller opts in.
   */
  now?: () => Date;
}

/**
 * True when two supplied state values are genuinely different US states: a
 * full name equals its code ("California" is "CA"), and unmapped values
 * fall back to prefix-stripped, case-insensitive text comparison. Shared by
 * the address-vs-declared and resolver-vs-declared checks so the rule
 * cannot drift apart.
 */
function statesDiffer(a: string, b: string): boolean {
  const codeA = toStateCode(a);
  const codeB = toStateCode(b);
  if (codeA !== null && codeB !== null) return codeA !== codeB;
  return stripPlacePrefix(a).toLowerCase() !== stripPlacePrefix(b).toLowerCase();
}

/**
 * Normalize the saved subject and resolve jurisdictions, publishing a
 * deterministic artifact under research/subject-location/. Never performs
 * network access; never modifies the request, coverage, or any other state.
 */
export async function normalizeSubjectLocation(
  workspacePath: string,
  taskId: string,
  options: SubjectLocationOptions,
): Promise<SubjectLocationOutcome> {
  // TypeScript callers get this from the signature; a plain-JS caller
  // omitting options gets a structured message instead of a TypeError on
  // the first property dereference.
  if (!options || typeof options.retrievedOn !== 'string' || options.retrievedOn.trim() === '') {
    throw new Error(
      'normalizeSubjectLocation requires options with a retrievedOn ISO date: proposals need an explicit retrieval date so identical inputs reproduce identical, repeat-safe artifacts.',
    );
  }
  const { root, request } = readTaskContext(workspacePath, taskId);
  const recordedAt = options.now ? options.now().toISOString() : options.retrievedOn;
  const retrievedOn = options.retrievedOn;
  const subject = request.subject;
  const caveats: string[] = [];
  const conflicts: ResolverConflict[] = [];
  const appliedRules: string[] = [];

  // 1. Normalization of supplied data only.
  const components = subject.address ? normalizeAddressLine(subject.address) : null;
  if (components) {
    appliedRules.push(...components.appliedRules);
    caveats.push(...components.caveats);
  }
  if (
    components?.components.state &&
    subject.state &&
    statesDiffer(subject.state, components.components.state)
  ) {
    conflicts.push({
      aspect: 'state',
      values: [components.components.state, subject.state],
      description: `The address line's state (${components.components.state}) differs from the subject's declared state (${subject.state}); both are preserved and no state proposal was made.`,
    });
  }
  const jurisdictionName = subject.jurisdiction ? stripPlacePrefix(subject.jurisdiction) : null;
  const addressCity = components?.components.city ?? null;
  const suppliedCityConflict =
    addressCity !== null &&
    jurisdictionName !== null &&
    addressCity.toLowerCase() !== jurisdictionName.toLowerCase();
  if (suppliedCityConflict) {
    conflicts.push({
      aspect: 'city',
      values: [components!.components.city!, subject.jurisdiction!],
      description: `The address line's city (${components!.components.city}) differs from the supplied jurisdiction (${subject.jurisdiction}); both are preserved as candidates.`,
    });
  }
  // A supplied jurisdiction identical to the supplied county is the one
  // deterministic county-level rule available without an authoritative source.
  // Compared by the shared rule on the jurisdiction as supplied, so "County of
  // Fresno" / "Fresno Co." is the county "Fresno County", while "City of
  // Fresno" — a city by its own label — is not (code review fix).
  const jurisdictionMatchesCounty =
    jurisdictionName !== null &&
    subject.county !== undefined &&
    subject.county !== null &&
    sameJurisdiction(subject.jurisdiction!, { name: subject.county, level: 'county' });

  // 2. Resolution: injected authoritative source first, deterministic
  //    supplied-data rules as the fallback. An adapter that throws (a
  //    network outage, a bug) degrades to the explicit `unavailable`
  //    outcome so supplied-data resolutions and the artifact survive.
  let resolverOutcome: ResolverOutcome | null = null;
  if (options.resolver) {
    try {
      resolverOutcome = ResolverOutcome.parse(
        await options.resolver.resolve({
          // Every query value is whitespace-collapsed (and prefix-stripped
          // for the city), so adapters can exact-match their gazetteers
          // without re-normalizing supplied text.
          apn: subject.apn ? collapse(subject.apn) : null,
          city: addressCity ?? jurisdictionName,
          county: subject.county ? collapse(subject.county) : null,
          state: subject.state ? collapse(subject.state) : null,
          coordinates: subject.coordinates ?? null,
        }),
      );
    } catch (error) {
      resolverOutcome = {
        status: 'unavailable',
        reason: `The resolver adapter threw: ${describeError(error)}`,
      };
    }
  }
  const sources: SourceRecord[] = [];
  const requestSourceId = evidenceRecordId('source', taskId, {
    kind: 'stakeholder-request',
    retrievedOn,
  });
  const requestSource: SourceRecord = SourceRecord.parse({
    sourceId: requestSourceId,
    citation: 'inputs/research-request.json (validated subject; customer-supplied values)',
    publisher: 'Stakeholder request',
    authority: 'primary-document',
    retrievedOn,
  });
  const resolverSourceIds = new Map<ResolverSource, string>();
  if (resolverOutcome && resolverOutcome.status !== 'unavailable') {
    for (const source of resolverOutcome.sources) {
      // The source identity covers every declared field, so two sources that
      // differ in asOf, authority, jurisdiction, URL, or public metadata can
      // never collapse onto one sourceId and collide in the evidence store.
      const sourceId = evidenceRecordId('source', taskId, {
        kind: 'jurisdiction-resolver',
        resolver: `${options.resolver!.name}@${options.resolver!.version}`,
        citation: source.citation,
        publisher: source.publisher,
        url: source.url ?? null,
        authority: source.authority,
        jurisdiction: source.jurisdiction ?? null,
        asOf: source.asOf ?? null,
        outputSource: source.outputSource,
        retrievedOn,
      });
      resolverSourceIds.set(source, sourceId);
      sources.push(
        SourceRecord.parse({
          sourceId,
          citation: source.citation,
          publisher: source.publisher,
          ...(source.url ? { url: source.url } : {}),
          authority: source.authority,
          ...(source.jurisdiction ? { jurisdiction: source.jurisdiction } : {}),
          ...(source.asOf ? { asOf: source.asOf } : {}),
          retrievedOn,
        }),
      );
    }
  }
  const resolverValues =
    resolverOutcome?.status === 'resolved'
      ? {
          city: resolverOutcome.city,
          county: resolverOutcome.county,
          state: resolverOutcome.state,
          permittingJurisdiction: resolverOutcome.permittingJurisdiction,
        }
      : null;
  // Per-aspect provenance: an aspect cites a source that declared support
  // for it. A source that declares no aspects supports every aspect; one
  // that declares aspects never supports an aspect it omitted, so the
  // fallback below cites only the undeclared sources.
  const undeclaredResolverSourceIds = [...resolverSourceIds.entries()]
    .filter(([source]) => source.aspects === undefined)
    .map(([, id]) => id);
  const resolverSourceForAspect = new Map<string, string>();
  for (const [source, id] of resolverSourceIds) {
    for (const aspect of source.aspects ?? ['city', 'county', 'permittingJurisdiction'])
      if (!resolverSourceForAspect.has(aspect)) resolverSourceForAspect.set(aspect, id);
  }
  if (resolverOutcome?.status === 'resolved' && resolverOutcome.caveat)
    caveats.push(resolverOutcome.caveat);
  if (resolverOutcome?.status === 'resolved') conflicts.push(...resolverOutcome.conflicts);
  // The resolver's state answer has no aspect of its own; it cross-checks
  // the declared state instead, so an authoritative disagreement is a
  // recorded conflict (which also suppresses the parcel.state proposal)
  // rather than a silently discarded answer.
  if (resolverValues?.state) {
    if (subject.state) {
      if (statesDiffer(subject.state, resolverValues.state)) {
        conflicts.push({
          aspect: 'state',
          values: [subject.state, resolverValues.state],
          description: `The authoritative resolver resolved the state as ${resolverValues.state}, which differs from the subject's declared state (${subject.state}); both are preserved and no state proposal was made.`,
        });
      }
    } else {
      caveats.push(
        `The authoritative resolver resolved the state as ${resolverValues.state}; it is recorded here, and no parcel.state proposal was made from it.`,
      );
    }
  }
  if (resolverOutcome?.status === 'ambiguous')
    caveats.push(
      resolverOutcome.caveat ??
        'The authoritative resolver returned more than one candidate; none was selected.',
    );
  if (resolverOutcome?.status === 'not-found')
    caveats.push(
      resolverOutcome.caveat ??
        `The authoritative resolver (${options.resolver!.name}) found no matching place; supplied values are preserved unverified.`,
    );
  if (resolverOutcome?.status === 'unavailable')
    caveats.push(`The authoritative resolver was unavailable: ${resolverOutcome.reason}`);

  const resolvedBy = (
    aspect: 'city' | 'county' | 'permittingJurisdiction',
  ): {
    value: string;
    level: 'city' | 'county' | 'other' | null;
    basis: 'resolver';
    sourceIds: string[];
    confidenceBasis: 'resolver';
  } | null => {
    if (!resolverValues) return null;
    const value =
      aspect === 'city'
        ? resolverValues.city
        : aspect === 'county'
          ? resolverValues.county
          : (resolverValues.permittingJurisdiction?.name ?? null);
    if (!value) return null;
    const level =
      aspect === 'permittingJurisdiction'
        ? (resolverValues.permittingJurisdiction?.level ?? null)
        : aspect === 'city'
          ? 'city'
          : 'county';
    const supporting = resolverSourceForAspect.get(aspect);
    const sourceIds = supporting ? [supporting] : undeclaredResolverSourceIds;
    if (!supporting && undeclaredResolverSourceIds.length === 0) {
      // Every source explicitly declared it does not support this aspect; the
      // resolver's value has no provenance, so the supplied-data rules own
      // the aspect and the dropped answer is recorded.
      caveats.push(
        `The authoritative resolver resolved the ${aspect === 'permittingJurisdiction' ? 'permitting jurisdiction' : aspect} as "${value}", but none of its sources declared support for that aspect; the value was not used.`,
      );
      return null;
    }
    return { value, level, basis: 'resolver', sourceIds, confidenceBasis: 'resolver' };
  };

  // Aspect table, in ticket order. Each entry: the resolution as decided.
  const aspects: AspectResolution[] = [];
  const pushAspect = (aspect: AspectResolution) => aspects.push(AspectResolution.parse(aspect));

  // County.
  const resolverCounty = resolvedBy('county');
  if (resolverCounty)
    pushAspect({
      aspect: 'county',
      outcome: 'resolved',
      value: resolverCounty.value,
      level: 'county',
      basis: 'resolver',
      sourceIds: resolverCounty.sourceIds,
      candidates: [],
      caveats: ['Resolved by the injected authoritative resolver.'],
    });
  else if (subject.county)
    pushAspect({
      aspect: 'county',
      outcome: 'resolved',
      value: collapse(subject.county),
      level: 'county',
      basis: 'supplied-data-rule',
      sourceIds: [requestSourceId],
      candidates: [],
      caveats: [
        'Customer-supplied county; deterministic supplied-data rule, not an authoritative boundary lookup.',
      ],
    });
  else
    pushAspect({
      aspect: 'county',
      outcome: resolverOutcome?.status === 'not-found' ? 'not-found' : 'unavailable',
      value: null,
      level: null,
      basis: 'none',
      sourceIds: [],
      candidates: [],
      caveats: ['No county was supplied and no authoritative source resolved one.'],
    });

  // City. An authoritative resolver answer wins; any conflicting supplied
  // inputs stay recorded in `conflicts` beside it. Without a resolver
  // answer, conflicting supplied inputs are preserved as unresolved
  // candidates instead of silently selecting one.
  const resolverCity = resolvedBy('city');
  if (resolverCity)
    pushAspect({
      aspect: 'city',
      outcome: 'resolved',
      value: resolverCity.value,
      level: 'city',
      basis: 'resolver',
      sourceIds: resolverCity.sourceIds,
      candidates: [],
      caveats: [
        'Resolved by the injected authoritative resolver.',
        ...(suppliedCityConflict ? ['Conflicting supplied city inputs remain recorded.'] : []),
      ],
    });
  else if (resolverOutcome?.status === 'ambiguous')
    pushAspect({
      aspect: 'city',
      outcome: 'ambiguous',
      value: null,
      level: null,
      basis: 'resolver',
      sourceIds: [...resolverSourceIds.values()],
      // Every candidate survives: the resolver's, plus the conflicting
      // supplied inputs when those disagree too.
      candidates: [
        ...resolverOutcome.candidates,
        ...(suppliedCityConflict
          ? [
              {
                value: addressCity!,
                level: 'city' as const,
                note: 'conflicting supplied city input from the address line',
              },
              {
                value: jurisdictionName!,
                level: null,
                note: 'conflicting supplied jurisdiction input',
              },
            ]
          : []),
      ],
      caveats: ['Ambiguous candidates preserved from the authoritative resolver.'],
    });
  else if (suppliedCityConflict)
    pushAspect({
      aspect: 'city',
      outcome: 'conflicted',
      value: null,
      level: null,
      basis: 'none',
      sourceIds: [],
      candidates: [
        { value: addressCity, level: 'city', note: 'from the address line city position' },
        { value: jurisdictionName, level: null, note: 'from the supplied jurisdiction' },
      ],
      caveats: ['Conflicting city inputs preserved; no city was selected.'],
    });
  else if (addressCity || jurisdictionName)
    pushAspect({
      aspect: 'city',
      outcome: 'resolved',
      value: addressCity ?? jurisdictionName!,
      level: 'city',
      basis: 'supplied-data-rule',
      sourceIds: [requestSourceId],
      candidates: [],
      caveats: [
        addressCity
          ? 'City taken from the address line city position; not verified against authoritative boundaries.'
          : 'City taken from the supplied "City of ..." jurisdiction label; incorporation not independently verified.',
      ],
    });
  else
    pushAspect({
      aspect: 'city',
      outcome: resolverOutcome?.status === 'not-found' ? 'not-found' : 'unavailable',
      value: null,
      level: null,
      basis: 'none',
      sourceIds: [],
      candidates: [],
      caveats: ['No city was supplied and no authoritative source resolved one.'],
    });

  // Permitting jurisdiction.
  const resolverJurisdiction = resolvedBy('permittingJurisdiction');
  if (resolverJurisdiction)
    pushAspect({
      aspect: 'permittingJurisdiction',
      outcome: 'resolved',
      value: resolverJurisdiction.value,
      level: resolverJurisdiction.level,
      basis: 'resolver',
      sourceIds: resolverJurisdiction.sourceIds,
      candidates: [],
      caveats: ['Resolved by the injected authoritative resolver.'],
    });
  else if (resolverOutcome?.status === 'ambiguous')
    pushAspect({
      aspect: 'permittingJurisdiction',
      outcome: 'ambiguous',
      value: null,
      level: null,
      basis: 'resolver',
      sourceIds: [...resolverSourceIds.values()],
      candidates: resolverOutcome.candidates,
      caveats: ['Permitting authority left undecided among the preserved candidates.'],
    });
  else if (jurisdictionName && jurisdictionMatchesCounty)
    pushAspect({
      aspect: 'permittingJurisdiction',
      outcome: 'resolved',
      value: collapse(subject.county!),
      level: 'county',
      basis: 'supplied-data-rule',
      sourceIds: [requestSourceId],
      candidates: [],
      caveats: [
        'The supplied jurisdiction equals the supplied county; county-level permitting assumed by deterministic supplied-data rule.',
      ],
    });
  else if (jurisdictionName)
    pushAspect({
      aspect: 'permittingJurisdiction',
      outcome: 'ambiguous',
      value: null,
      level: null,
      basis: 'none',
      sourceIds: [],
      candidates: [
        {
          value: jurisdictionName,
          level: 'city',
          note: 'supplied jurisdiction label; incorporation not confirmed',
        },
        ...(subject.county
          ? [
              {
                value: stripPlacePrefix(subject.county),
                level: 'county' as const,
                note: 'supplied county; unincorporated permitting possible',
              },
            ]
          : []),
      ],
      caveats: [
        'Permitting authority is not provable from supplied data alone; candidates preserved instead of silently selecting one.',
      ],
    });
  else
    pushAspect({
      aspect: 'permittingJurisdiction',
      outcome: resolverOutcome?.status === 'not-found' ? 'not-found' : 'unavailable',
      value: null,
      level: null,
      basis: 'none',
      sourceIds: [],
      candidates: [],
      caveats: ['No jurisdiction was supplied and no authoritative source resolved one.'],
    });

  const result = SubjectLocationResult.parse({
    originalSubject: subject,
    components: components?.components ?? null,
    normalizedAddressLine: components?.normalizedLine ?? null,
    apn: subject.apn ? collapse(subject.apn) : null,
    county: subject.county ? collapse(subject.county) : null,
    state: subject.state ? collapse(subject.state) : null,
    coordinates: subject.coordinates ?? null,
    appliedRules,
    caveats,
    conflicts,
    aspects,
    outOfScope: [],
    resolver: options.resolver
      ? { name: options.resolver.name, version: options.resolver.version }
      : null,
  });

  // 3. Proposals: source-linked, scoped to requested catalog fields.
  const resolverOutputs = new Map(
    [...resolverSourceIds.entries()].map(([source, id]) => [id, source.outputSource]),
  );
  const proposals = buildProposals(request, result, {
    requestSource,
    resolverSourceRecords: sources,
    resolverOutputs,
    recordedAt,
    resolverConfidence: resolverOutcome?.status === 'resolved' ? resolverOutcome.confidence : null,
  });
  result.outOfScope = proposals.outOfScope;

  const snapshot = {
    formatVersion: 'subject-location-1' as const,
    taskId,
    requestSha256: artifactHash(canonicalJson(request)),
    result,
  };
  const bytes = canonicalJson(snapshot);
  const relativePath = `research/subject-location/location-${artifactHash(bytes)}.json`;
  const { path, repeated } = publishArtifactOnce(root, relativePath, bytes);
  return {
    relativePath,
    path,
    repeated,
    result,
    proposals: {
      taskId,
      sources: proposals.sources,
      facts: proposals.facts,
      evidence: proposals.evidence,
      exportSources: proposals.exportSources,
    },
  };
}

/** Map resolved aspects onto requested catalog fields as PB-021 proposals. */
function buildProposals(
  request: ResearchRequest,
  result: SubjectLocationResult,
  context: {
    requestSource: SourceRecord;
    resolverSourceRecords: SourceRecord[];
    resolverOutputs: Map<string, ResolverSource['outputSource']>;
    recordedAt: string;
    resolverConfidence: 'low' | 'medium' | 'high' | null;
  },
): SubjectLocationProposals & { outOfScope: SubjectLocationResult['outOfScope'] } {
  const requested = new Set(request.requestedFieldIds);
  const sources: SourceRecord[] = [context.requestSource, ...context.resolverSourceRecords];
  const facts: ProposedFact[] = [];
  const evidence: EvidenceItem[] = [];
  const outOfScope: SubjectLocationResult['outOfScope'] = [];
  const push = (input: {
    fieldId: string;
    aspect: string;
    value: string;
    supportingPassage: string;
    supportingLocator: string;
    sourceId: string;
    derivation: DerivationMethod;
    claimType: ClaimType;
    confidence: 'low' | 'medium' | 'high';
    confidenceRationale: string;
  }) => {
    if (!requested.has(input.fieldId)) {
      outOfScope.push({
        fieldId: input.fieldId,
        aspect: input.aspect,
        reason: "field is not in this task's requestedFieldIds; proposal skipped",
      });
      return;
    }
    // The fact identity includes its source: a later retrieval date (or an
    // upgraded resolver) is a new retrieval with a new sourceId, so it must
    // produce a new fact instead of colliding with the earlier record.
    const factId = evidenceRecordId('fact', request.taskId, {
      aspect: input.aspect,
      fieldId: input.fieldId,
      value: input.value,
      sourceId: input.sourceId,
    });
    // Intake does not bound customer text, but evidence records are bounded;
    // an over-long value or provenance degrades that one field to an explicit
    // skip instead of rejecting the whole stage.
    const fact = ProposedFact.safeParse({
      factId,
      value: input.value,
      supportingPassage: input.supportingPassage,
      supportingLocator: input.supportingLocator,
      sourceId: input.sourceId,
      claimType: input.claimType,
      derivation: input.derivation,
    });
    if (!fact.success) {
      outOfScope.push({
        fieldId: input.fieldId,
        aspect: input.aspect,
        reason: `normalized value or provenance exceeds evidence-record bounds (${fact.error.issues[0]?.message ?? 'invalid record'}); proposal skipped`,
      });
      return;
    }
    const item = EvidenceItem.safeParse({
      evidenceId: evidenceRecordId('evidence', request.taskId, {
        factId,
        recordedAt: context.recordedAt,
      }),
      subjectId: input.fieldId,
      fact: fact.data,
      confidence: input.confidence,
      confidenceRationale: input.confidenceRationale,
      recordedAt: context.recordedAt,
    });
    if (!item.success) {
      outOfScope.push({
        fieldId: input.fieldId,
        aspect: input.aspect,
        reason: `provenance or caveat text exceeds evidence-record bounds (${item.error.issues[0]?.message ?? 'invalid record'}); proposal skipped`,
      });
      return;
    }
    facts.push(fact.data);
    evidence.push(item.data);
  };
  const customer = {
    sourceId: context.requestSource.sourceId,
    derivation: 'customer-provided' as const,
    claimType: 'document-extract' as const,
  };
  // Supplied values, proposed from the stakeholder request itself.
  if (result.apn)
    push({
      fieldId: 'parcel.apn',
      aspect: 'apn',
      value: result.apn,
      supportingPassage: `Supplied subject APN: ${result.apn}`,
      supportingLocator: 'subject.apn',
      ...customer,
      confidence: 'low',
      confidenceRationale:
        'Customer-supplied identifier; unverified. Proposals are not verified facts.',
    });
  if (result.normalizedAddressLine)
    push({
      fieldId: 'parcel.situs_address',
      aspect: 'situsAddress',
      value: result.normalizedAddressLine,
      supportingPassage: `Supplied subject address: ${request.subject.address ?? ''}`,
      supportingLocator: 'subject.address',
      ...customer,
      confidence: 'low',
      confidenceRationale: `Deterministic normalization of supplied text (rules: ${result.appliedRules.length ? result.appliedRules.join('; ') : 'whitespace only'}); unverified.`,
    });
  if (result.coordinates)
    push({
      fieldId: 'parcel.location',
      aspect: 'coordinates',
      value: `${result.coordinates.lat},${result.coordinates.lon}`,
      supportingPassage: `Supplied subject coordinates: lat ${result.coordinates.lat}, lon ${result.coordinates.lon}`,
      supportingLocator: 'subject.coordinates',
      ...customer,
      confidence: 'low',
      confidenceRationale:
        'Customer-supplied coordinates only; coordinates alone never prove parcel identity.',
    });
  const stateConflict = result.conflicts.some((c) => c.aspect === 'state');
  if (result.state && stateConflict) {
    // The conflict record promises no side was selected, so no state proposal
    // is made — same rule as a conflicted city. Only a REQUESTED field gets
    // an outOfScope entry; an unrequested field is simply never proposed.
    if (requested.has('parcel.state'))
      outOfScope.push({
        fieldId: 'parcel.state',
        aspect: 'state',
        reason: 'conflicting state inputs preserved; no state was selected',
      });
  } else if (result.state)
    push({
      fieldId: 'parcel.state',
      aspect: 'state',
      value: result.state,
      supportingPassage: `Supplied subject state: ${result.state}`,
      supportingLocator: 'subject.state',
      ...customer,
      confidence: 'medium',
      confidenceRationale: 'Customer-supplied state; unverified.',
    });
  // Resolved aspects.
  for (const aspect of result.aspects) {
    if (aspect.outcome !== 'resolved' || aspect.value === null) continue;
    const aspectSourceId = aspect.sourceIds[0] ?? null;
    const fromResolver = aspect.basis === 'resolver' && aspectSourceId !== null;
    // The permitting jurisdiction is the government that holds land-use
    // authority over the parcel, which is what controlling_entity asks for;
    // planning_agency keeps its earlier, approximate mapping.
    const fieldIds =
      aspect.aspect === 'city'
        ? ['parcel.city']
        : aspect.aspect === 'county'
          ? ['parcel.county']
          : ['jurisdiction.planning_agency', 'jurisdiction.controlling_entity'];
    const confidence: 'low' | 'medium' | 'high' = fromResolver
      ? context.resolverConfidence === 'high'
        ? 'high'
        : context.resolverConfidence === 'medium'
          ? 'medium'
          : 'low'
      : 'low';
    for (const fieldId of fieldIds)
      push({
        fieldId,
        aspect: aspect.aspect,
        value: aspect.value,
        supportingPassage: fromResolver
          ? `Authoritative resolver entry supporting ${aspect.aspect} "${aspect.value}"${aspect.level ? ` (${aspect.level} level)` : ''}`
          : `Supplied subject data supporting ${aspect.aspect} "${aspect.value}"`,
        supportingLocator: fromResolver
          ? `resolver:${result.resolver?.name ?? 'unknown'}`
          : 'subject inputs',
        sourceId: fromResolver ? aspectSourceId! : context.requestSource.sourceId,
        derivation: fromResolver ? 'source-extracted-value' : 'customer-provided',
        claimType: fromResolver ? 'assertion' : 'document-extract',
        confidence,
        confidenceRationale: `${aspect.caveats.join(' ')} Proposals are not verified research facts.`,
      });
  }
  // Explicit public metadata for every source, so a later PB-019 export
  // can cite them; this is still not verification. Adapter sources keep the
  // sourceType and primary flag their adapter declared — never rewritten.
  const exportSources = sources.map((source) => {
    const isRequestSource = source.sourceId === context.requestSource.sourceId;
    const adapterOutput = context.resolverOutputs.get(source.sourceId) ?? null;
    return SourceExportMetadata.parse({
      sourceId: source.sourceId,
      output: {
        id: source.sourceId,
        sourceType: isRequestSource
          ? 'intake-record'
          : (adapterOutput?.sourceType ?? 'resolver-source'),
        publisher: source.publisher,
        title: isRequestSource
          ? 'Validated research request subject'
          : (adapterOutput?.title ?? source.publisher),
        locator: isRequestSource
          ? 'inputs/research-request.json'
          : (adapterOutput?.locator ?? 'resolver output'),
        primary: isRequestSource ? false : (adapterOutput?.primary ?? false),
      },
    });
  });
  return { taskId: request.taskId, sources, facts, evidence, exportSources, outOfScope };
}

/** Verified reader for the published subject-location artifact. */
export function readSubjectLocation(
  workspacePath: string,
  taskId: string,
  relativePath: string,
): { taskId: string; result: SubjectLocationResult } {
  const { root, request } = readTaskContext(workspacePath, taskId);
  const snapshot = readHashBoundArtifact(
    root,
    relativePath,
    /^research\/subject-location\/location-([a-f0-9]{64})\.json$/,
    z.strictObject({
      formatVersion: z.literal('subject-location-1'),
      taskId: RequestId,
      requestSha256: z.string().regex(/^[a-f0-9]{64}$/),
      result: SubjectLocationResult,
    }),
  );
  if (snapshot.taskId !== taskId || snapshot.requestSha256 !== artifactHash(canonicalJson(request)))
    throw new Error('subject-location artifact request mismatch');
  return { taskId: snapshot.taskId, result: snapshot.result };
}
