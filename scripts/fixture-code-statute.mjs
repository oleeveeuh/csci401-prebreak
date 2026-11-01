/**
 * Deliberately synthetic code-and-statute resolver: a deterministic, offline
 * CodeStatuteResolver adapter for PB-029 tests and demonstrations.
 * Every ordinance, statute, section number, and quotation below is fictional;
 * nothing here is real law, and no entry may be read as legal authority.
 *
 * Modes are chosen with the `mode` option (the query is jurisdiction-wide, so
 * there is no parcel key to switch on):
 *
 *   found (default)  — city zoning code, state statute, state guidance, and a
 *                      secondary summary; current, superseded, and
 *                      not-yet-effective provisions; an empty search
 *   text-disagreement — two sources quote one section differently
 *   bad-status       — provisions whose status contradicts their dates
 *   mixed-jurisdiction — includes a city code from another city and a
 *                      statute from another state
 *   related          — includes the sphere-of-influence city's code
 *   not-found        — no authority matched
 *   unavailable      — code host unreachable
 *   bad-index        — a provision cites a missing source
 *   throws           — resolver throws
 */

function cityCode(name = 'Example', publisher = 'Example City Clerk') {
  return {
    citation: `Synthetic ${name} Municipal Code, Title 17 Zoning (fictional), current through Ord. 2026-04`,
    publisher,
    authority: 'municipal-code',
    jurisdiction: { name, level: 'city' },
    asOf: '2026-08-01',
    url: `https://codes.example.gov/${name.toLowerCase()}/title-17`,
    outputSource: {
      sourceType: 'municipal-code',
      title: `${name} Municipal Code Title 17 (fictional)`,
      locator: `fixture://code/${name.toLowerCase()}/title-17`,
      primary: true,
    },
  };
}

function stateStatute(name = 'California') {
  return {
    citation: `Synthetic ${name} Government Code (fictional)`,
    publisher: `${name} Legislature (fictional)`,
    authority: 'statute',
    jurisdiction: { name, level: 'state' },
    asOf: '2026-01-01',
    outputSource: {
      sourceType: 'state-statute',
      title: `${name} Government Code (fictional)`,
      locator: `fixture://statute/${name.toLowerCase()}/gov`,
      primary: true,
    },
  };
}

function stateGuidance() {
  return {
    citation: 'Synthetic state housing department guidance memo on lot splits (fictional)',
    publisher: 'State Housing Department (fictional)',
    authority: 'standard-of-practice',
    jurisdiction: { name: 'CA', level: 'state' },
    publishedOn: '2025-02-10',
    outputSource: {
      sourceType: 'agency-guidance',
      title: 'Lot Split Guidance Memo (fictional)',
      locator: 'fixture://guidance/lot-splits',
      primary: false,
    },
  };
}

function summarySrc() {
  return {
    citation: 'Synthetic land-use law blog summary (fictional)',
    publisher: 'Example Land Use Blog (fictional)',
    authority: 'secondary-source',
    jurisdiction: { name: 'California', level: 'state' },
    outputSource: {
      sourceType: 'secondary-summary',
      title: 'Lot Splits Explained (fictional)',
      locator: 'fixture://blog/lot-splits',
      primary: false,
    },
  };
}

const HEIGHT_CURRENT = {
  sourceIndex: 0,
  locator: 'Sec. 17.20.040.A',
  heading: 'Maximum height in the R-1 district',
  text: 'No main building in the R-1 district shall exceed thirty-five (35) feet in height (fictional).',
  fieldIds: ['standards.max_height', 'standards.max_stories'],
  status: 'current',
  effectiveOn: '2024-03-01',
  history: [
    { action: 'enacted', reference: 'Ord. 1998-02', effectiveOn: '1998-05-01' },
    {
      action: 'amended',
      reference: 'Ord. 2024-01',
      adoptedOn: '2024-01-30',
      effectiveOn: '2024-03-01',
    },
  ],
};

function foundOutput() {
  return {
    kind: 'found',
    sources: [cityCode(), stateStatute(), stateGuidance(), summarySrc()],
    provisions: [
      HEIGHT_CURRENT,
      {
        sourceIndex: 0,
        locator: 'Former Sec. 17.20.040.A',
        heading: 'Maximum height (before Ord. 2024-01)',
        text: 'No main building in the R-1 district shall exceed thirty (30) feet in height (fictional).',
        fieldIds: ['standards.max_height'],
        status: 'superseded',
        supersededBy: 'Sec. 17.20.040.A',
        history: [{ action: 'amended', reference: 'Ord. 2024-01', effectiveOn: '2024-03-01' }],
      },
      {
        sourceIndex: 0,
        locator: 'Sec. 17.20.050',
        heading: 'Minimum lot area',
        text: 'The minimum lot area in the R-1 district is six thousand (6,000) square feet (fictional).',
        fieldIds: ['standards.min_lot_area', 'parcel.gross_acres'],
        status: 'current',
      },
      {
        sourceIndex: 0,
        locator: 'Sec. 17.20.060',
        heading: 'Parking (pending amendment)',
        text: 'One covered parking space is required per dwelling unit (fictional).',
        fieldIds: ['standards.parking'],
        status: 'not-yet-effective',
        effectiveOn: '2027-01-01',
        history: [
          {
            action: 'amended',
            reference: 'Ord. 2026-09',
            adoptedOn: '2026-10-14',
            effectiveOn: '2027-01-01',
          },
        ],
      },
      {
        sourceIndex: 1,
        locator: 'Gov. Code § 66411.7(a)',
        heading: 'Ministerial approval of urban lot splits',
        text: 'A local agency shall ministerially approve a parcel map for an urban lot split that meets the requirements of this section (fictional).',
        fieldIds: ['standards.min_lot_area', 'land_use.existing_entitlements'],
        status: 'current',
        effectiveOn: '2022-01-01',
        history: [
          { action: 'enacted', reference: 'Stats. 2021, ch. 162', effectiveOn: '2022-01-01' },
        ],
      },
      {
        sourceIndex: 2,
        locator: 'Memo p. 3',
        text: 'Agencies should not apply discretionary design review to qualifying lot splits (fictional).',
        fieldIds: ['standards.design_review'],
        status: 'current',
      },
      {
        sourceIndex: 3,
        locator: 'Paragraph 4',
        text: 'Lot splits are now allowed on almost any single-family lot (fictional).',
        fieldIds: ['standards.min_lot_area'],
        status: 'current',
      },
    ],
    searches: [
      { sourceIndex: 0, terms: 'inclusionary housing R-1', resultCount: 0 },
      { sourceIndex: 1, terms: 'urban lot split ministerial', resultCount: 1 },
    ],
  };
}

function textDisagreementOutput() {
  return {
    kind: 'found',
    sources: [
      cityCode(),
      {
        ...cityCode('Example', 'Example Code Publisher (fictional)'),
        authority: 'commercial-database',
      },
    ],
    provisions: [
      HEIGHT_CURRENT,
      {
        ...HEIGHT_CURRENT,
        sourceIndex: 1,
        locator: 'Section 17.20.040(A)',
        text: 'No main building in the R-1 district shall exceed thirty (30) feet in height (fictional).',
      },
    ],
  };
}

function badStatusOutput() {
  return {
    kind: 'found',
    sources: [cityCode()],
    provisions: [
      { ...HEIGHT_CURRENT, locator: 'Sec. A', effectiveOn: '2030-01-01' },
      {
        ...HEIGHT_CURRENT,
        locator: 'Sec. B',
        status: 'not-yet-effective',
        effectiveOn: '2020-01-01',
      },
      { ...HEIGHT_CURRENT, locator: 'Sec. C', status: 'superseded', history: [] },
      { ...HEIGHT_CURRENT, locator: 'Sec. D' },
    ],
  };
}

function mixedOutput() {
  return {
    kind: 'found',
    sources: [cityCode(), cityCode('Elsewhere', 'Elsewhere City Clerk'), stateStatute('Nevada')],
    provisions: [
      HEIGHT_CURRENT,
      { ...HEIGHT_CURRENT, sourceIndex: 1, text: 'Elsewhere height rule (fictional).' },
      { ...HEIGHT_CURRENT, sourceIndex: 2, locator: 'NRS 1.1', text: 'Nevada rule (fictional).' },
    ],
    searches: [{ sourceIndex: 1, terms: 'height', resultCount: 1 }],
  };
}

function relatedOutput() {
  return {
    kind: 'found',
    sources: [cityCode(), cityCode('Neighborton', 'Neighborton City Clerk')],
    provisions: [
      HEIGHT_CURRENT,
      {
        sourceIndex: 1,
        locator: 'Sec. 90.10',
        heading: 'Prezoning on annexation',
        text: 'Territory proposed for annexation shall be prezoned before the annexation is filed (fictional).',
        fieldIds: ['land_use.base_zoning_code'],
        status: 'current',
      },
    ],
  };
}

/**
 * @param {{ mode?: string, calls?: unknown[] }} [options]
 */
export function fixtureCodeStatuteResolver(options = {}) {
  const mode = options.mode ?? 'found';
  return {
    name: 'fixture-code-statute',
    version: '1',
    async resolve(query) {
      options.calls?.push(query);
      if (mode === 'throws') throw new Error('code host timed out');
      if (mode === 'not-found')
        return { kind: 'not-found', searchNote: 'No code is indexed for this jurisdiction.' };
      if (mode === 'unavailable')
        return { kind: 'unavailable', reason: 'Code host offline for maintenance.' };
      if (mode === 'bad-index') {
        const output = foundOutput();
        output.provisions[0] = { ...output.provisions[0], sourceIndex: 99 };
        return output;
      }
      if (mode === 'text-disagreement') return textDisagreementOutput();
      if (mode === 'bad-status') return badStatusOutput();
      if (mode === 'mixed-jurisdiction') return mixedOutput();
      if (mode === 'related') return relatedOutput();
      return foundOutput();
    },
  };
}
