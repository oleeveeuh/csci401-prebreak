/**
 * Deliberately synthetic jurisdiction gazetteer: a deterministic, offline
 * JurisdictionResolver adapter for PB-024 tests and demonstrations. Every
 * place below is fictional; nothing here is authoritative geographic data,
 * and no entry may be read as real-world boundary or permitting fact.
 *
 * The adapter exists to exercise the resolver CONTRACT — source linking,
 * ambiguity preservation, explicit conflicts, and not-found/unavailable
 * outcomes — without network access. A production adapter would wrap a real
 * authoritative source and is out of scope.
 */

export const FIXTURE_GAZETTEER = [
  {
    key: 'example',
    city: 'Example',
    county: 'Example County',
    state: 'CA',
    center: { lat: 34.0556, lon: -117.1825 },
    permitting: { name: 'Example', level: 'city' },
    // Two sources with declared aspect support: exercises per-aspect
    // provenance (the county record must cite the county source, the city
    // and permitting records the place source).
    sources: [
      {
        citation: 'Synthetic fixture gazetteer, entry "example" (fictional)',
        publisher: 'Prebreak synthetic fixtures',
        authority: 'agency-database',
        jurisdiction: 'US-CA',
        asOf: '2026-01-01',
        outputSource: {
          sourceType: 'gis',
          title: 'Synthetic fixture gazetteer (fictional)',
          locator: 'fixture://gazetteer/example',
          primary: false,
        },
        aspects: ['city', 'permittingJurisdiction'],
      },
      {
        citation: 'Synthetic fixture gazetteer, county record for "example" (fictional)',
        publisher: 'Prebreak synthetic fixtures',
        authority: 'agency-database',
        jurisdiction: 'US-CA',
        asOf: '2026-01-01',
        outputSource: {
          sourceType: 'county-record',
          title: 'Synthetic fixture county record (fictional)',
          locator: 'fixture://gazetteer/example/county',
          primary: true,
        },
        aspects: ['county'],
      },
    ],
  },
  {
    // Two similarly named places: exercises ambiguity preservation.
    key: 'springfield-city',
    city: 'Springfield',
    county: 'Torrence County',
    state: 'CA',
    center: { lat: 35.0, lon: -118.0 },
    permitting: { name: 'Springfield', level: 'city' },
    source: {
      citation: 'Synthetic fixture gazetteer, entry "springfield-city" (fictional)',
      publisher: 'Prebreak synthetic fixtures',
      authority: 'agency-database',
      jurisdiction: 'US-CA',
      asOf: '2026-01-01',
      outputSource: {
        sourceType: 'gis',
        title: 'Synthetic fixture gazetteer (fictional)',
        locator: 'fixture://gazetteer/springfield-city',
        primary: false,
      },
    },
  },
  {
    key: 'springfield-county-island',
    city: 'Springfield',
    county: 'Meridian County',
    state: 'CA',
    center: { lat: 36.5, lon: -119.5 },
    permitting: { name: 'Meridian County', level: 'county' },
    source: {
      citation: 'Synthetic fixture gazetteer, entry "springfield-county-island" (fictional)',
      publisher: 'Prebreak synthetic fixtures',
      authority: 'agency-database',
      jurisdiction: 'US-CA',
      asOf: '2026-01-01',
      outputSource: {
        sourceType: 'gis',
        title: 'Synthetic fixture gazetteer (fictional)',
        locator: 'fixture://gazetteer/springfield-county-island',
        primary: false,
      },
    },
  },
];

const normalize = (value) =>
  (value ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/^(city|town)\s+of\s+/i, '')
    .toLowerCase();

const clone = (entry) => JSON.parse(JSON.stringify(entry));

/**
 * Deterministic fixture resolver. Behaviour knobs, all documented for tests:
 * - `mode: 'resolved' | 'ambiguous' | 'not-found' | 'unavailable'`
 * - `coordinateRadius`: squared degrees; a supplied coordinate farther than
 *   this from the matched entry is reported as an explicit conflict.
 */
export function fixtureJurisdictionResolver({
  mode = 'resolved',
  coordinateRadius = 1,
  unavailableReason = 'The fixture resolver is unavailable for this scenario.',
} = {}) {
  return {
    name: 'fixture-gazetteer',
    version: '1',
    async resolve(query) {
      if (mode === 'unavailable') return { status: 'unavailable', reason: unavailableReason };
      const wanted = [normalize(query.city), normalize(query.county)].filter(Boolean);
      if (!wanted.length) return { status: 'not-found', sources: [] };
      const matches = FIXTURE_GAZETTEER.filter(
        (entry) =>
          wanted.includes(normalize(entry.city)) ||
          wanted.includes(normalize(entry.county)) ||
          wanted.includes(normalize(`${entry.city} County`)),
      );
      if (!matches.length) return { status: 'not-found', sources: [] };
      if (mode === 'not-found') return { status: 'not-found', sources: [] };
      if (mode === 'ambiguous' || matches.length > 1) {
        return {
          status: 'ambiguous',
          candidates: matches.map((entry) => ({
            value: entry.permitting.name,
            level: entry.permitting.level,
            note: `fixture entry ${entry.key} (${entry.county}, ${entry.state})`,
          })),
          caveat:
            'The synthetic gazetteer holds more than one matching fictional place; none was selected.',
          sources: [],
        };
      }
      const entry = matches[0];
      const conflicts = [];
      if (query.coordinates) {
        const squared =
          (query.coordinates.lat - entry.center.lat) ** 2 +
          (query.coordinates.lon - entry.center.lon) ** 2;
        if (squared > coordinateRadius) {
          conflicts.push({
            aspect: 'coordinates',
            values: [
              `${query.coordinates.lat},${query.coordinates.lon}`,
              `${entry.center.lat},${entry.center.lon}`,
            ],
            description: `Supplied coordinates are far from the synthetic fixture's center for ${entry.city}; the mismatch is preserved, not resolved.`,
          });
        }
      }
      return {
        status: 'resolved',
        city: entry.city,
        county: entry.county,
        state: entry.state,
        permittingJurisdiction: { ...entry.permitting },
        confidence: 'high',
        caveat:
          'Synthetic fixture resolution; entries are fictional and values are not verified research facts.',
        conflicts,
        sources: (entry.sources ?? [entry.source]).map(clone),
      };
    },
  };
}
