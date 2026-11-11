/**
 * Deliberately synthetic code-and-statute resolver for PB-033
 * development-standards stage tests and demonstrations.
 * Every ordinance, section number, and quotation is fictional;
 * nothing here is real law.
 *
 * Modes (pass as options.mode):
 *   found (default)     — binding municipal-code provisions for max_height and min_lot_area
 *   waiver-only         — guidance-only for max_height (simulates a variance memo record)
 *   base-plus-waiver    — binding code + guidance waiver memo for max_height
 *   not-found           — resolver found no matching provisions
 *   unavailable         — code host unreachable
 */

function cityCode() {
  return {
    citation:
      'Synthetic Example Municipal Code, Title 18 Development Standards (fictional), ' +
      'current through Ord. 2026-07',
    publisher: 'Example City Clerk (fictional)',
    authority: 'municipal-code',
    jurisdiction: { name: 'City of Example', level: 'city' },
    asOf: '2026-08-01',
    url: 'https://codes.example.gov/title-18',
    outputSource: {
      sourceType: 'municipal-code',
      title: 'Example Municipal Code Title 18 (fictional)',
      locator: 'fixture://standards/example/title-18',
      primary: true,
    },
  };
}

function waiverMemo() {
  return {
    citation:
      'Synthetic Example variance procedures memo (fictional), ' +
      'Director of Planning memo, August 2025',
    publisher: 'Example Planning Department (fictional)',
    authority: 'standard-of-practice',
    jurisdiction: { name: 'City of Example', level: 'city' },
    publishedOn: '2025-08-01',
    outputSource: {
      sourceType: 'agency-guidance',
      title: 'Example Variance Procedures Memo (fictional)',
      locator: 'fixture://standards/example/variance-memo',
      primary: false,
    },
  };
}

const HEIGHT_BINDING = {
  sourceIndex: 0,
  locator: 'Sec. 18.10.030.B',
  heading: 'Maximum height — residential zones',
  text: 'No structure in an R-2 residential zone shall exceed forty (40) feet in height (fictional).',
  fieldIds: ['standards.max_height'],
  status: 'current',
  effectiveOn: '2026-01-01',
  history: [{ action: 'enacted', reference: 'Ord. 2026-01', effectiveOn: '2026-01-01' }],
};

const LOT_AREA_BINDING = {
  sourceIndex: 0,
  locator: 'Sec. 18.10.020.A',
  heading: 'Minimum lot area — residential zones',
  text: 'The minimum lot area in an R-2 zone is five thousand (5,000) square feet (fictional).',
  fieldIds: ['standards.min_lot_area'],
  status: 'current',
  effectiveOn: '2026-01-01',
};

const HEIGHT_WAIVER_GUIDANCE = {
  sourceIndex: 0,
  locator: 'Memo § 3.2',
  heading: 'Height variance — discretionary review',
  text: 'Applicants may request a height variance of up to ten (10) feet through discretionary review (fictional).',
  fieldIds: ['standards.max_height'],
  status: 'current',
};

const COVERAGE_BINDING = {
  sourceIndex: 0,
  locator: 'Sec. 18.10.050.A',
  heading: 'Maximum parcel coverage — agricultural zones',
  // Fictional text mirroring Table 2-3 AE structure; "None" with a footnote
  // reference is intentionally used so the normalization gate fires.
  text: 'No maximum parcel coverage is established for parcels in the AE zone. See note (10) for applicable definition (fictional).',
  fieldIds: ['standards.max_lot_coverage'],
  status: 'current',
  effectiveOn: '2026-01-01',
};

function foundOutput() {
  return {
    kind: 'found',
    sources: [cityCode()],
    provisions: [HEIGHT_BINDING, LOT_AREA_BINDING],
    searches: [{ sourceIndex: 0, terms: 'height limit R-2 residential', resultCount: 2 }],
  };
}

function withCoverageOutput() {
  return {
    kind: 'found',
    sources: [cityCode()],
    provisions: [COVERAGE_BINDING],
    searches: [{ sourceIndex: 0, terms: 'lot coverage AE zone', resultCount: 1 }],
  };
}

function waiverOnlyOutput() {
  return {
    kind: 'found',
    sources: [waiverMemo()],
    provisions: [HEIGHT_WAIVER_GUIDANCE],
    searches: [{ sourceIndex: 0, terms: 'height variance', resultCount: 1 }],
  };
}

function basePlusWaiverOutput() {
  return {
    kind: 'found',
    sources: [cityCode(), waiverMemo()],
    provisions: [HEIGHT_BINDING, HEIGHT_WAIVER_GUIDANCE],
    searches: [{ sourceIndex: 0, terms: 'height limit variance R-2', resultCount: 2 }],
  };
}

export function fixtureStandardsResolver(options = {}) {
  const mode = options.mode ?? 'found';
  return {
    name: 'fixture-standards',
    version: '1',
    async resolve(_query) {
      switch (mode) {
        case 'found':
          return foundOutput();
        case 'waiver-only':
          return waiverOnlyOutput();
        case 'base-plus-waiver':
          return basePlusWaiverOutput();
        case 'with-coverage':
          return withCoverageOutput();
        case 'not-found':
          return {
            kind: 'not-found',
            searchNote: 'No provisions found for this jurisdiction (fixture).',
          };
        case 'unavailable':
          return { kind: 'unavailable', reason: 'Code host unreachable (fixture).' };
        default:
          throw new Error(`fixture-standards: unknown mode "${mode}"`);
      }
    },
  };
}
