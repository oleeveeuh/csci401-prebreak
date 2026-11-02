/**
 * Deliberately synthetic zoning/planning resolver: a deterministic, offline
 * ZoningPlanningResolver adapter for PB-028 tests and demonstrations.
 * Every record below is fictional; nothing here is authoritative zoning data,
 * and no entry may be read as real-world land-use information.
 *
 * Fixture modes keyed on query.apn (or query.address when APN is null):
 *
 *   found             — single city source, all 11 proposed fields, asOf set
 *   conflict          — two city sources disagree on base_zoning_code
 *   ambiguous         — multiple parcels matched the query
 *   not-found         — no zoning record matched the query
 *   unavailable       — data source temporarily unreachable
 *   wrong-jurisdiction — found but echoJurisdiction mismatches query
 *   split-zoned       — parcel straddles two zones; human decision required
 *   no-housing        — found but housing-element fields are absent
 *   mixed-jurisdiction — found: one valid city source + one unrelated source
 *   county-assessor   — found: city source for planning fields + county source
 *                       for assessor_zoning
 *   address-only      — found via address (no APN); echoes correct address
 *   address-mismatch  — found but echoed address does not match query
 *
 * Subject used across most tests: APN '0123-456-789', City of Example, CA.
 */

/**
 * City of Example planning source.
 * jurisdiction.name uses the canonical short form returned by the fixture
 * jurisdiction resolver (permittingJurisdiction.value = 'Example').
 * The stage's normalizeJurisdictionName strips "City/Town of" prefixes so
 * "City of Example" and "Example" compare equal; either form works here.
 * @param {string} name
 */
function citySrc(name = 'Example City Planning Department') {
  return {
    citation: `Synthetic City of Example Zoning Code (fictional), accessed via ${name}`,
    publisher: name,
    authority: 'municipal-code',
    jurisdiction: { name: 'Example', level: 'city' },
    asOf: '2025-03-01',
    url: 'https://planning.example.gov/zoning/0123-456-789',
    outputSource: {
      sourceType: 'municipal-zoning',
      title: 'City of Example Zoning Map (fictional)',
      locator: 'fixture://zoning/example/0123-456-789',
      primary: true,
    },
  };
}

function countyAssessorSrc() {
  return {
    citation: 'Synthetic Example County Assessor zoning classification (fictional)',
    publisher: 'Example County Assessor',
    authority: 'agency-database',
    jurisdiction: { name: 'Example County', level: 'county' },
    asOf: '2025-01-15',
    outputSource: {
      sourceType: 'county-assessor',
      title: 'Example County Assessor Zoning Record (fictional)',
      locator: 'fixture://assessor-zoning/example/0123-456-789',
      primary: false,
    },
  };
}

/** A source from an unrelated city — should be rejected for all planning fields. */
function unrelatedCitySrc() {
  return {
    citation: 'Synthetic City of Elsewhere Zoning Code (fictional)',
    publisher: 'City of Elsewhere Planning Dept',
    authority: 'municipal-code',
    jurisdiction: { name: 'Elsewhere', level: 'city' },
    outputSource: {
      sourceType: 'municipal-zoning',
      title: 'City of Elsewhere Zoning Map (fictional)',
      locator: 'fixture://zoning/elsewhere/0123-456-789',
      primary: false,
    },
  };
}

/** An alternative city source (agency-database) for conflict tests. */
function altCitySrc() {
  return {
    citation: 'Synthetic City of Example GIS Portal (fictional)',
    publisher: 'Example City GIS Portal',
    authority: 'agency-database',
    jurisdiction: { name: 'Example', level: 'city' },
    outputSource: {
      sourceType: 'gis-portal',
      title: 'City of Example GIS Zoning Layer (fictional)',
      locator: 'fixture://gis/example/zoning/0123-456-789',
      primary: false,
    },
  };
}

/** All 11 proposed fields, single source (sourceIndex 0). */
function allFields(passage = 'Synthetic zoning record (fictional)') {
  return {
    'land_use.assessor_zoning': [
      {
        value: 'R-1',
        sourceIndex: 0,
        supportingPassage: `${passage} — assessor zoning: R-1`,
        supportingLocator: 'fixture://zoning/example/0123-456-789#assessor-zoning',
        date: '2025-03-01',
        dateKind: 'effective',
      },
    ],
    'land_use.base_zoning_code': [
      {
        value: 'R-1',
        sourceIndex: 0,
        supportingPassage: `${passage} — base zoning code: R-1`,
        supportingLocator: 'fixture://zoning/example/0123-456-789#base-code',
        date: '2025-03-01',
        dateKind: 'effective',
      },
    ],
    'land_use.base_zoning_name': [
      {
        value: 'Single-Family Residential',
        sourceIndex: 0,
        supportingPassage: `${passage} — base zoning name: Single-Family Residential`,
        supportingLocator: 'fixture://zoning/example/0123-456-789#base-name',
      },
    ],
    'land_use.general_plan_designation': [
      {
        value: 'Low Density Residential',
        sourceIndex: 0,
        supportingPassage: `${passage} — general plan: Low Density Residential`,
        supportingLocator: 'fixture://zoning/example/0123-456-789#gp-designation',
        date: '2022-11-08',
        dateKind: 'effective',
      },
    ],
    'land_use.gp_density_min': [
      {
        value: '1.0',
        sourceIndex: 0,
        supportingPassage: `${passage} — GP min density: 1.0 du/ac`,
        supportingLocator: 'fixture://zoning/example/0123-456-789#gp-density',
      },
    ],
    'land_use.gp_density_max': [
      {
        value: '8.0',
        sourceIndex: 0,
        supportingPassage: `${passage} — GP max density: 8.0 du/ac`,
        supportingLocator: 'fixture://zoning/example/0123-456-789#gp-density',
      },
    ],
    'land_use.specific_plan': [
      {
        value: 'None',
        sourceIndex: 0,
        supportingPassage: `${passage} — specific plan: None`,
        supportingLocator: 'fixture://zoning/example/0123-456-789#specific-plan',
      },
    ],
    'land_use.planning_area': [
      {
        value: 'Central District',
        sourceIndex: 0,
        supportingPassage: `${passage} — planning area: Central District`,
        supportingLocator: 'fixture://zoning/example/0123-456-789#planning-area',
      },
    ],
    'land_use.overlay_zones': [
      {
        value: '["Hillside Management","Flood Zone"]',
        sourceIndex: 0,
        supportingPassage: `${passage} — overlays: Hillside Management, Flood Zone`,
        supportingLocator: 'fixture://zoning/example/0123-456-789#overlays',
      },
    ],
    'land_use.housing_element_site': [
      {
        value: 'true',
        sourceIndex: 0,
        supportingPassage: `${passage} — housing element site: yes`,
        supportingLocator: 'fixture://zoning/example/0123-456-789#housing-element',
        date: '2023-07-01',
        dateKind: 'effective',
      },
    ],
    'land_use.housing_element_capacity': [
      {
        value: '12',
        sourceIndex: 0,
        supportingPassage: `${passage} — housing element capacity: 12 units`,
        supportingLocator: 'fixture://zoning/example/0123-456-789#housing-capacity',
      },
    ],
  };
}

/** Returns a ZoningResolverOutput for the given APN mode. */
export function fixtureZoningResolver({ addressEcho = 'faithful' } = {}) {
  return {
    name: 'fixture-zoning',
    version: '1.0.0-fixture',

    /** @param {{ apn: string | null, address: string | null, jurisdiction: string }} query */
    async resolve(query) {
      const apn = query.apn ?? '';

      // Address-only query: echo the queried address back (faithfully by
      // default; `addressEcho: 'wrong'` echoes a different address so the
      // stage's address comparison can be exercised).
      if (query.apn === null) {
        return {
          kind: 'found',
          echoApn: null,
          echoAddress:
            addressEcho === 'wrong' ? '300 Different Avenue, Example, CA 90000' : query.address,
          sources: [citySrc()],
          fields: {
            'land_use.base_zoning_code': [
              {
                value: 'R-1',
                sourceIndex: 0,
                supportingPassage: 'Synthetic address-only fixture (fictional) — base code: R-1',
              },
            ],
          },
        };
      }

      // found (default)
      if (apn === '0123-456-789') {
        return {
          kind: 'found',
          echoApn: '0123-456-789',
          echoAddress: null,
          sources: [citySrc()],
          fields: allFields(),
        };
      }

      // conflict — two city sources disagree on base_zoning_code
      if (apn === 'zoning-conflict') {
        return {
          kind: 'found',
          echoApn: 'zoning-conflict',
          echoAddress: null,
          sources: [citySrc(), altCitySrc()],
          fields: {
            'land_use.base_zoning_code': [
              {
                value: 'R-1',
                sourceIndex: 0,
                supportingPassage:
                  'Synthetic zoning code source A (fictional) — base zoning code: R-1',
                supportingLocator: 'fixture://zoning/example/zoning-conflict#base-code-a',
                date: '2025-03-01',
                dateKind: 'effective',
              },
              {
                value: 'R-2',
                sourceIndex: 1,
                supportingPassage: 'Synthetic GIS source B (fictional) — base zoning code: R-2',
                supportingLocator: 'fixture://gis/example/zoning-conflict#base-code-b',
                date: '2024-12-15',
                dateKind: 'data-as-of',
              },
            ],
            'land_use.base_zoning_name': [
              {
                value: 'Single-Family Residential',
                sourceIndex: 0,
                supportingPassage:
                  'Synthetic source A (fictional) — base zoning name: Single-Family Residential',
              },
            ],
          },
        };
      }

      // ambiguous
      if (apn === 'zoning-ambiguous') {
        return {
          kind: 'ambiguous',
          candidates: [
            { id: 'parcel-a', description: 'Parcel 0123-456-789 portion A (fictional)' },
            { id: 'parcel-b', description: 'Parcel 0123-456-789 portion B (fictional)' },
          ],
          sources: [citySrc()],
        };
      }

      // not-found
      if (apn === 'zoning-not-found') {
        return {
          kind: 'not-found',
          searchNote: 'No zoning record found for APN zoning-not-found in synthetic fixture data.',
        };
      }

      // unavailable
      if (apn === 'zoning-unavailable') {
        return {
          kind: 'unavailable',
          reason: 'Synthetic fixture: zoning data source temporarily unreachable.',
        };
      }

      // wrong-jurisdiction via echoApn mismatch — stage rejects before processing fields
      if (apn === 'zoning-wrong-jurisdiction') {
        return {
          kind: 'found',
          echoApn: '9999-999-999',
          echoAddress: null,
          sources: [citySrc()],
          fields: allFields(),
        };
      }

      // wrong-jurisdiction via null echoApn when APN was supplied
      if (apn === 'zoning-apn-null-echo') {
        return {
          kind: 'found',
          echoApn: null,
          echoAddress: null,
          sources: [citySrc()],
          fields: allFields(),
        };
      }

      // split-zoned — parcel straddles two zones
      if (apn === 'zoning-split-zoned') {
        return {
          kind: 'split-zoned',
          description:
            'Parcel zoning-split-zoned (fictional) straddles R-1 and C-1 zones. ' +
            'A human must decide which designation governs the proposed development.',
          zones: ['R-1 (Single-Family Residential, ~60%)', 'C-1 (Neighborhood Commercial, ~40%)'],
          sources: [citySrc()],
        };
      }

      // no-housing — found but housing-element fields absent
      if (apn === 'zoning-no-housing') {
        const fields = allFields();
        const {
          'land_use.housing_element_site': _hs,
          'land_use.housing_element_capacity': _hc,
          ...rest
        } = fields;
        return {
          kind: 'found',
          echoApn: 'zoning-no-housing',
          echoAddress: null,
          sources: [citySrc()],
          fields: rest,
        };
      }

      // mixed-jurisdiction — source 0 valid city, source 1 unrelated city
      if (apn === 'zoning-mixed-jurisdiction') {
        return {
          kind: 'found',
          echoApn: 'zoning-mixed-jurisdiction',
          echoAddress: null,
          sources: [citySrc(), unrelatedCitySrc()],
          fields: {
            'land_use.base_zoning_code': [
              {
                value: 'R-1',
                sourceIndex: 0,
                supportingPassage: 'Synthetic City of Example source (fictional) — R-1',
              },
              {
                value: 'B-2',
                sourceIndex: 1,
                supportingPassage:
                  'Synthetic City of Elsewhere source (fictional) — B-2 (wrong jurisdiction)',
              },
            ],
          },
        };
      }

      // county-assessor — city source for planning fields + county source for assessor_zoning
      if (apn === 'zoning-county-assessor') {
        return {
          kind: 'found',
          echoApn: 'zoning-county-assessor',
          echoAddress: null,
          sources: [citySrc(), countyAssessorSrc()],
          fields: {
            'land_use.assessor_zoning': [
              {
                value: 'R-A',
                sourceIndex: 1,
                supportingPassage:
                  'Synthetic Example County Assessor (fictional) — assessor zoning: R-A',
                supportingLocator: 'fixture://assessor-zoning/example/zoning-county-assessor',
              },
            ],
            'land_use.base_zoning_code': [
              {
                value: 'R-1',
                sourceIndex: 0,
                supportingPassage:
                  'Synthetic City of Example planning source (fictional) — base code: R-1',
              },
            ],
          },
        };
      }

      // address-only — no APN, echoes the correct normalized address
      if (apn === '' && query.address !== null) {
        return {
          kind: 'found',
          echoApn: null,
          echoAddress: query.address,
          sources: [citySrc()],
          fields: {
            'land_use.base_zoning_code': [
              {
                value: 'R-1',
                sourceIndex: 0,
                supportingPassage: 'Synthetic address-only fixture (fictional) — base code: R-1',
              },
            ],
          },
        };
      }

      // address-mismatch — address-only but echoes wrong address
      if (apn === 'zoning-address-mismatch') {
        return {
          kind: 'found',
          echoApn: null,
          echoAddress: '999 Wrong Street, Example, CA 90000',
          sources: [citySrc()],
          fields: {
            'land_use.base_zoning_code': [
              {
                value: 'R-1',
                sourceIndex: 0,
                supportingPassage: 'Synthetic address-mismatch fixture (fictional)',
              },
            ],
          },
        };
      }

      // default fallback
      return {
        kind: 'not-found',
        searchNote: `No fixture data for APN "${apn}".`,
      };
    },
  };
}
