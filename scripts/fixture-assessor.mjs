/**
 * Deliberately synthetic assessor resolver: a deterministic, offline
 * AssessorResolver adapter for PB-025 tests and demonstrations. Every parcel
 * below is fictional; nothing here is authoritative assessor data, and no
 * entry may be read as a real-world property record.
 *
 * Six fixture modes keyed on APN (passed via query.apn):
 *
 *   found          — single source, all standard fields
 *   ambiguous      — two candidates matched (caller must narrow by APN)
 *   not-found      — no parcel matched the query
 *   unavailable    — assessor system temporarily unreachable
 *   conflict       — two sources return different gross_acres values
 *   pb024-conflict — assessor situs disagrees with PB-024's normalized address
 *
 * Subject APN used across tests: '0123-456-789' (from examples/sponsor/input.example.json)
 */

/** @param {string} mode */
function makeSource(mode, index = 0) {
  const sources = {
    found: [
      {
        citation: 'Synthetic Example County Assessor record (fictional)',
        publisher: 'Example County Assessor',
        url: 'https://assessor.example.gov/parcel/0123-456-789',
        outputSource: {
          sourceType: 'county-assessor',
          title: 'Example County Assessor Parcel Record (fictional)',
          locator: 'fixture://assessor/example/0123-456-789',
          primary: true,
        },
      },
    ],
    conflict: [
      {
        citation: 'Synthetic Example County Assessor record, source A (fictional)',
        publisher: 'Example County Assessor (Source A)',
        outputSource: {
          sourceType: 'county-assessor',
          title: 'Example County Assessor Record A (fictional)',
          locator: 'fixture://assessor/example/0123-456-789/a',
          primary: true,
        },
      },
      {
        citation: 'Synthetic Example County Assessor record, source B (fictional)',
        publisher: 'Example County Assessor (Source B)',
        outputSource: {
          sourceType: 'county-assessor',
          title: 'Example County Assessor Record B (fictional)',
          locator: 'fixture://assessor/example/0123-456-789/b',
          primary: false,
        },
      },
    ],
    'pb024-conflict': [
      {
        citation: 'Synthetic Example County Assessor record, pb024-conflict mode (fictional)',
        publisher: 'Example County Assessor',
        outputSource: {
          sourceType: 'county-assessor',
          title: 'Example County Assessor Record (pb024-conflict, fictional)',
          locator: 'fixture://assessor/example/0123-456-789/pb024-conflict',
          primary: true,
        },
      },
    ],
  };
  const arr = sources[mode] ?? sources.found;
  return arr[index] ?? arr[0];
}

/** @type {import('../src/orchestration/parcel-assessor.js').AssessorResolver} */
export function fixtureAssessorResolver(mode = 'found') {
  return {
    name: 'fixture-assessor',
    version: '1',
    async resolve(_query) {
      switch (mode) {
        case 'found':
          return {
            kind: 'found',
            sources: [makeSource('found', 0)],
            fields: {
              'parcel.assessor_id': [
                {
                  value: 'APN-0123-456-789',
                  sourceIndex: 0,
                  supportingPassage: 'Parcel ID: APN-0123-456-789',
                },
              ],
              'parcel.situs_address': [
                {
                  value: '100 N Main St, Example, CA 90000',
                  sourceIndex: 0,
                  supportingPassage: 'Situs: 100 N Main St, Example, CA 90000',
                },
              ],
              'parcel.zip_code': [{ value: '90000', sourceIndex: 0 }],
              'parcel.city': [{ value: 'Example', sourceIndex: 0 }],
              'parcel.state': [{ value: 'CA', sourceIndex: 0 }],
              'parcel.gross_acres': [
                { value: '0.25', sourceIndex: 0, supportingPassage: 'Lot size: 0.25 acres' },
              ],
              'ownership.vesting_owner': [
                {
                  value: 'John A. Smith and Jane B. Smith, as joint tenants',
                  sourceIndex: 0,
                  supportingPassage: 'Owner: John A. Smith and Jane B. Smith, as joint tenants',
                },
              ],
              'ownership.owner_type': [{ value: 'individual', sourceIndex: 0 }],
              'ownership.mail_address': [
                { value: '100 N Main St, Example, CA 90000', sourceIndex: 0 },
              ],
              'assessment.land_value': [{ value: '300000', sourceIndex: 0 }],
              'assessment.improvement_value': [{ value: '150000', sourceIndex: 0 }],
              'assessment.total_value': [{ value: '450000', sourceIndex: 0 }],
              'assessment.year': [{ value: '2026', sourceIndex: 0 }],
              'assessment.tax_amount': [{ value: '5625.00', sourceIndex: 0 }],
              'assessment.tax_status': [{ value: 'current', sourceIndex: 0 }],
              'transfer.last_date': [
                {
                  value: '2020-06-15',
                  sourceIndex: 0,
                  supportingPassage: 'Last transfer: 2020-06-15',
                },
              ],
              'transfer.last_price': [{ value: '525000', sourceIndex: 0 }],
              'parcel.current_use': [{ value: 'SFR', sourceIndex: 0 }],
              'parcel.net_acres': [{ value: '0.23', sourceIndex: 0 }],
            },
          };

        case 'ambiguous':
          return {
            kind: 'ambiguous',
            candidates: [
              { id: 'amb-001', description: '100 N Main St, Example, CA (residential parcel)' },
              { id: 'amb-002', description: '100 N Main St, Example, CA (commercial parcel)' },
            ],
            sources: [makeSource('found', 0)],
          };

        case 'not-found':
          return {
            kind: 'not-found',
            searchNote:
              'No parcel record found for APN 0123-456-789 in synthetic fixture gazetteer.',
          };

        case 'unavailable':
          return {
            kind: 'unavailable',
            reason: 'Synthetic assessor fixture: simulated temporary system outage.',
          };

        case 'conflict': {
          // Two sources agree on most fields but disagree on gross_acres:
          // source A says 0.25 ac, source B says 0.32 ac — delta > 5%.
          return {
            kind: 'found',
            sources: [makeSource('conflict', 0), makeSource('conflict', 1)],
            fields: {
              'parcel.assessor_id': [
                { value: 'APN-0123-456-789', sourceIndex: 0 },
                { value: 'APN-0123-456-789', sourceIndex: 1 },
              ],
              'parcel.situs_address': [
                { value: '100 N Main St, Example, CA 90000', sourceIndex: 0 },
                { value: '100 N Main St, Example, CA 90000', sourceIndex: 1 },
              ],
              'parcel.city': [
                { value: 'Example', sourceIndex: 0 },
                { value: 'Example', sourceIndex: 1 },
              ],
              'parcel.state': [
                { value: 'CA', sourceIndex: 0 },
                { value: 'CA', sourceIndex: 1 },
              ],
              'ownership.vesting_owner': [
                { value: 'John A. Smith', sourceIndex: 0 },
                { value: 'John A. Smith', sourceIndex: 1 },
              ],
              'parcel.gross_acres': [
                {
                  value: '0.25',
                  sourceIndex: 0,
                  supportingPassage: 'Lot size (source A): 0.25 acres',
                },
                {
                  value: '0.32',
                  sourceIndex: 1,
                  supportingPassage: 'Lot size (source B): 0.32 acres',
                },
              ],
            },
          };
        }

        case 'pb024-conflict': {
          // Assessor situs uses a different address than PB-024 normalized value.
          return {
            kind: 'found',
            sources: [makeSource('pb024-conflict', 0)],
            fields: {
              'parcel.assessor_id': [{ value: 'APN-0123-456-789', sourceIndex: 0 }],
              'parcel.situs_address': [
                {
                  value: '100 N Main Street Unit 1, Example, CA 90000',
                  sourceIndex: 0,
                  supportingPassage: 'Situs: 100 N Main Street Unit 1, Example, CA 90000',
                },
              ],
              'parcel.city': [{ value: 'Example', sourceIndex: 0 }],
              'parcel.state': [{ value: 'CA', sourceIndex: 0 }],
              'ownership.vesting_owner': [{ value: 'John A. Smith', sourceIndex: 0 }],
            },
          };
        }

        default:
          throw new Error(`Unknown fixture-assessor mode: ${mode}`);
      }
    },
  };
}
