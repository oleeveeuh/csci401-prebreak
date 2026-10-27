/**
 * Deliberately synthetic GIS layers: a deterministic, offline GisResolver
 * adapter for PB-026 tests and demonstrations. Every value below is
 * fictional; nothing here is real parcel, hazard, or transit data.
 *
 * The adapter exercises the resolver CONTRACT (source and retrieval
 * metadata, parcel matching, coverage gaps, conflicts, and the non-found
 * outcomes) without network access. A production adapter would wrap real
 * county, state, and federal layers and is out of scope.
 */

const source = (key, publisher, service, authorityLevel, title) => ({
  citation: `Synthetic ${title} (fictional), fixture layer "${key}"`,
  publisher,
  service,
  authorityLevel,
  asOf: '2026-01-01',
  outputSource: {
    sourceType: 'gis',
    title: `${title} (fictional)`,
    locator: `fixture://gis/${key}`,
    primary: false,
  },
});

/** Sources, by index, used by the layers below. */
export const FIXTURE_GIS_SOURCES = [
  source(
    'parcels',
    'Example County GIS',
    'parcels/FeatureServer/0',
    'county',
    'Example County parcel layer',
  ),
  source(
    'elevation',
    'Synthetic elevation program',
    'elevation/ImageServer',
    'federal',
    'Elevation and slope model',
  ),
  source(
    'flood',
    'Synthetic flood mapping program',
    'flood-hazard/MapServer/28',
    'federal',
    'Flood hazard layer',
  ),
  source(
    'seismic',
    'Synthetic state geological survey',
    'seismic-hazard/MapServer',
    'state',
    'Seismic hazard zones',
  ),
  source(
    'fire',
    'Synthetic state fire agency',
    'fire-hazard/MapServer',
    'state',
    'Fire hazard severity zones',
  ),
  source(
    'transit',
    'Synthetic regional transit agency',
    'transit-stops/FeatureServer',
    'regional',
    'Transit stops',
  ),
  source(
    'parcels-alt',
    'Synthetic regional planning GIS',
    'regional-parcels/FeatureServer',
    'regional',
    'Regional parcel layer',
  ),
];

const boundary = (apn) => ({ basis: 'boundary', apn });

function baseLayers(apn) {
  return [
    {
      layer: 'parcel-geometry',
      sourceIndex: 0,
      fieldIds: [
        'parcel.location',
        'parcel.boundary',
        'parcel.gross_acres',
        'parcel.lot_dimensions',
        'parcel.frontage',
      ],
      coverage: 'covered',
      parcelMatch: { basis: 'apn', apn },
      values: {
        'parcel.location': { value: '{"lat":34.0556,"lon":-117.1825}' },
        'parcel.boundary': {
          value: 'Polygon reference fixture://gis/parcels/0123456789 (4 vertices)',
        },
        'parcel.gross_acres': { value: '0.52', unit: 'acre' },
        'parcel.lot_dimensions': { value: '120 ft x 189 ft (approximate)' },
        'parcel.frontage': { value: '120', unit: 'ft' },
      },
    },
    {
      layer: 'terrain',
      sourceIndex: 1,
      fieldIds: ['physical.topography', 'physical.slope'],
      coverage: 'covered',
      parcelMatch: boundary(apn),
      values: {
        'physical.topography': { value: 'Gently sloping to the southwest' },
        'physical.slope': { value: '{"min":1,"max":4}', unit: 'percent' },
      },
    },
    {
      layer: 'flood-hazard',
      sourceIndex: 2,
      fieldIds: ['physical.flood_zone'],
      coverage: 'covered',
      parcelMatch: boundary(apn),
      values: { 'physical.flood_zone': { value: 'Zone X (area of minimal flood hazard)' } },
    },
    {
      layer: 'seismic',
      sourceIndex: 3,
      fieldIds: ['physical.fault_zone', 'physical.liquefaction', 'physical.landslide'],
      coverage: 'covered',
      parcelMatch: boundary(apn),
      values: {
        'physical.fault_zone': { value: 'Not within a mapped fault rupture zone' },
        'physical.liquefaction': { value: 'Within a mapped liquefaction zone' },
        'physical.landslide': { value: 'Not within a mapped landslide zone' },
      },
    },
    {
      layer: 'fire-hazard',
      sourceIndex: 4,
      fieldIds: ['physical.wildfire'],
      coverage: 'covered',
      parcelMatch: boundary(apn),
      values: { 'physical.wildfire': { value: 'Moderate fire hazard severity zone' } },
    },
    {
      layer: 'transit',
      sourceIndex: 5,
      fieldIds: ['services.transit'],
      coverage: 'covered',
      parcelMatch: boundary(apn),
      values: {
        'services.transit': { value: '["Route 7 bus stop, 0.2 mi","Route 12 bus stop, 0.4 mi"]' },
      },
    },
  ];
}

/**
 * A fixture GisResolver.
 *
 * Modes:
 * - `found` (default): every layer covered and matched by APN or boundary.
 * - `point-only`: the parcel-geometry layer is matched only by a point (naming the right APN).
 * - `wrong-apn`: the parcel-geometry layer names a different APN.
 * - `not-covered`: the flood layer has no data for the location.
 * - `layer-unavailable`: the seismic layer could not be read.
 * - `conflict`: a second parcel layer reports a different acreage.
 * - `extra-fields`: the parcel layer also returns fields another stage owns.
 * - `invalid-value`: the slope value is not a range.
 * - `ambiguous`, `not-found`, `unavailable`: whole-lookup outcomes.
 * - `throws`: the resolver throws.
 */
export function fixtureGisResolver({ mode = 'found', apn = '0123-456-789' } = {}) {
  return {
    name: 'fixture-gis',
    version: '1',
    async resolve(query) {
      if (mode === 'throws') throw new Error('fixture GIS service timed out');
      if (mode === 'unavailable')
        return { kind: 'unavailable', reason: 'fixture GIS portal offline' };
      if (mode === 'not-found')
        return { kind: 'not-found', searchNote: 'no parcel at the fixture location' };
      if (mode === 'ambiguous') {
        return {
          kind: 'ambiguous',
          candidates: [
            { id: '0123-456-789', description: 'Fixture parcel A' },
            { id: '0123-456-790', description: 'Fixture parcel B' },
          ],
        };
      }
      const layers = baseLayers(apn);
      const byName = (name) => layers.find((l) => l.layer === name);
      // A point that even names the right APN still does not prove parcel identity.
      if (mode === 'point-only') byName('parcel-geometry').parcelMatch = { basis: 'point', apn };
      if (mode === 'wrong-apn')
        byName('parcel-geometry').parcelMatch = { basis: 'apn', apn: '9999-999-999' };
      if (mode === 'not-covered') {
        Object.assign(byName('flood-hazard'), {
          coverage: 'not-covered',
          values: {},
          note: 'the fixture location falls outside the mapped flood panels',
        });
      }
      if (mode === 'layer-unavailable') {
        Object.assign(byName('seismic'), {
          coverage: 'unavailable',
          values: {},
          note: 'fixture seismic service error',
        });
      }
      if (mode === 'conflict') {
        layers.push({
          layer: 'regional-parcels',
          sourceIndex: 6,
          fieldIds: ['parcel.gross_acres'],
          coverage: 'covered',
          parcelMatch: { basis: 'apn', apn },
          values: { 'parcel.gross_acres': { value: '0.61', unit: 'acre' } },
        });
      }
      if (mode === 'extra-fields') {
        const parcel = byName('parcel-geometry');
        parcel.fieldIds.push('land_use.planning_area', 'physical.trees');
        parcel.values['land_use.planning_area'] = { value: 'Fixture planning area 3' };
        parcel.values['physical.trees'] = { value: 'Two street trees' };
      }
      if (mode === 'invalid-value')
        byName('terrain').values['physical.slope'] = { value: 'gentle' };
      // Answer only the layers the query asked about, as a real adapter would.
      const wanted = new Set(query.fieldIds);
      const asked = layers.filter((l) => l.fieldIds.some((id) => wanted.has(id)));
      return {
        kind: 'found',
        sources: FIXTURE_GIS_SOURCES,
        layers: asked.length > 0 ? asked : layers,
      };
    },
  };
}
