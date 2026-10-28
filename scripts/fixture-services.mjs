/**
 * Deliberately synthetic utilities, public services, and site-condition
 * answers: a deterministic, offline ServicesResolver for PB-027 tests and
 * demonstrations. Every provider, district, and value below is fictional.
 *
 * The default answers include a realistic mistake on purpose: the water
 * district's service-area map claims capacity. The stage must turn that into
 * requires-document, because a map shows availability, not capacity.
 */

const source = (key, publisher, kind, authorityLevel, title) => ({
  citation: `Synthetic ${title} (fictional), fixture "${key}"`,
  publisher,
  kind,
  authorityLevel,
  asOf: '2026-01-01',
  outputSource: {
    sourceType: kind,
    title: `${title} (fictional)`,
    locator: `fixture://services/${key}`,
    primary: false,
  },
});

/** Sources, by index, used by the findings below. */
export const FIXTURE_SERVICES_SOURCES = [
  source(
    'water-map',
    'Example Water District',
    'service-area-map',
    'special-district',
    'Water service-area map',
  ),
  source(
    'water-letter',
    'Example Water District',
    'will-serve-letter',
    'special-district',
    'Will-serve letter',
  ),
  source(
    'sewer-map',
    'Example Sanitation District',
    'service-area-map',
    'special-district',
    'Sewer service-area map',
  ),
  source(
    'electric',
    'Example Power Company',
    'provider-record',
    'private-recorded',
    'Electric service record',
  ),
  source(
    'broadband',
    'Synthetic broadband map',
    'dataset',
    'federal',
    'Broadband availability dataset',
  ),
  source(
    'fire',
    'Example Fire Protection District',
    'service-area-map',
    'special-district',
    'Fire district map',
  ),
  source(
    'city',
    'City of Example',
    'public-record',
    'municipal',
    'City services and right-of-way records',
  ),
  source(
    'schools',
    'Example Unified School District',
    'service-area-map',
    'special-district',
    'School attendance areas',
  ),
  source(
    'air',
    'Synthetic regional air district',
    'dataset',
    'regional',
    'Air quality constraints dataset',
  ),
  source(
    'water-map-alt',
    'Synthetic regional water agency',
    'service-area-map',
    'regional',
    'Regional water service map',
  ),
];

const at = (apn) => ({ basis: 'boundary', apn });

function baseFindings(apn) {
  const supported = (fieldId, sourceIndex, value, extra = {}) => ({
    fieldId,
    outcome: 'supported',
    sourceIndex,
    parcelMatch: at(apn),
    value,
    ...extra,
  });
  return [
    supported('services.water_provider', 0, 'Example Water District'),
    supported('services.water_service', 0, 'Within the service area; existing 1-inch connection'),
    // The deliberate mistake: a service-area map claiming capacity.
    supported('services.water_capacity', 0, 'Adequate capacity'),
    supported('services.sewer_provider', 2, 'Example Sanitation District'),
    supported(
      'services.sewer_service',
      2,
      'Within the service area; lateral available at the street',
    ),
    supported(
      'services.stormwater',
      6,
      'Curb inlet on the frontage street; city storm drain system',
    ),
    supported('services.electric', 3, 'Example Power Company; overhead service from the street'),
    {
      fieldId: 'services.electric_capacity',
      outcome: 'requires-document',
      note: 'capacity depends on the project load',
      requestedDocuments: ['utility load letter'],
    },
    { fieldId: 'services.gas', outcome: 'not-found', note: 'no gas main mapped within 500 ft' },
    supported('services.telecom', 4, '["Fiber, up to 1 Gbps","Cable, up to 500 Mbps"]'),
    supported('services.fire', 5, 'Example Fire Protection District, Station 3 (1.1 mi)'),
    supported('services.police', 6, 'City of Example Police Department'),
    supported('services.schools', 7, '["Example Elementary","Example Middle","Example High"]'),
    supported('services.refuse', 6, 'City of Example franchise hauler'),
    supported(
      'physical.road_conditions',
      6,
      'Two-lane paved street with curb, gutter, and sidewalk',
    ),
    supported('physical.utility_poles', 3, '["Pole on the north frontage"]'),
    {
      fieldId: 'physical.geotechnical',
      outcome: 'unavailable',
      note: 'fixture state geology portal offline',
    },
    supported('physical.air_quality', 8, 'Within a regional nonattainment area for ozone'),
    {
      fieldId: 'physical.cultural',
      outcome: 'not-found',
      note: 'no recorded resources in the fixture index',
    },
  ];
}

/**
 * A fixture ServicesResolver.
 *
 * Modes:
 * - `found` (default): the findings above.
 * - `will-serve`: water capacity is confirmed by the district's will-serve letter.
 * - `point-only`: water service is matched only by a point.
 * - `conflict`: a second map names a different water provider.
 * - `extra-fields`: also answers a PB-026 field and an unrequested field.
 * - `invalid-value`: the telecom list is not a list.
 * - `ambiguous`, `not-found`, `unavailable`: whole-lookup outcomes.
 * - `throws`: the resolver throws.
 */
export function fixtureServicesResolver({ mode = 'found', apn = '0123-456-789' } = {}) {
  return {
    name: 'fixture-services',
    version: '1',
    async resolve(query) {
      if (mode === 'throws') throw new Error('fixture services lookup timed out');
      if (mode === 'unavailable')
        return { kind: 'unavailable', reason: 'fixture services portal offline' };
      if (mode === 'not-found')
        return { kind: 'not-found', searchNote: 'no service records for the fixture parcel' };
      if (mode === 'ambiguous') {
        return {
          kind: 'ambiguous',
          candidates: [
            { id: '0123-456-789', description: 'Fixture parcel A' },
            { id: '0123-456-790', description: 'Fixture parcel B' },
          ],
        };
      }
      const findings = baseFindings(apn);
      const byField = (fieldId) => findings.find((f) => f.fieldId === fieldId);
      if (mode === 'will-serve') {
        Object.assign(byField('services.water_capacity'), {
          sourceIndex: 1,
          value: 'District commits to serve 12 units; adequate capacity confirmed',
        });
      }
      if (mode === 'point-only')
        byField('services.water_service').parcelMatch = { basis: 'point', apn };
      if (mode === 'conflict') {
        findings.push({
          fieldId: 'services.water_provider',
          outcome: 'supported',
          sourceIndex: 9,
          parcelMatch: at(apn),
          value: 'Example Regional Water Agency',
        });
      }
      if (mode === 'extra-fields') {
        findings.push(
          {
            fieldId: 'physical.flood_zone',
            outcome: 'supported',
            sourceIndex: 6,
            parcelMatch: at(apn),
            value: 'Zone X',
          },
          { fieldId: 'services.water_capacity', outcome: 'not-found', note: 'duplicate check' },
        );
      }
      if (mode === 'invalid-value') byField('services.telecom').value = 'fiber';
      const wanted = new Set(query.fieldIds);
      const extra = mode === 'extra-fields' ? new Set(['physical.flood_zone']) : new Set();
      return {
        kind: 'found',
        sources: FIXTURE_SERVICES_SOURCES,
        findings: findings.filter((f) => wanted.has(f.fieldId) || extra.has(f.fieldId)),
      };
    },
  };
}
